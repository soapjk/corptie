import SwiftUI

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

private struct SSHConfigurationAPIError: Decodable { let error: String }

@MainActor
protocol SSHWorkspaceAPI {
    func listConnections() async throws -> SSHConnectionsEnvelope
    func inspectAlias(_ alias: String) async throws -> SSHHostInspection
    func testConnection(source: String, fingerprint: String) async throws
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

    private func sourceKey(_ source: String) -> String { source.contains(where: { $0.isWhitespace }) || source.hasPrefix("/") ? "command" : "hostAlias" }

    func listConnections() async throws -> SSHConnectionsEnvelope { try await request("ssh/connections") }
    func inspectAlias(_ alias: String) async throws -> SSHHostInspection {
        try await request("ssh/connections/inspect", input: [sourceKey(alias): alias])
    }
    func testConnection(source: String, fingerprint: String) async throws {
        struct Result: Decodable { let connected: Bool }
        let result: Result = try await request("ssh/connections/test", input: [sourceKey(source): source, "fingerprint": fingerprint])
        guard result.connected else { throw URLError(.cannotConnectToHost) }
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

    func request<T: Decodable>(_ path: String, input: [String: String]? = nil) async throws -> T {
        var request = URLRequest(url: baseURL.appending(path: path))
        request.timeoutInterval = 30
        if let input {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(input)
        }
        let (data, response) = try await URLSession.shared.data(for: request)
        try Task.checkCancellation()
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            let message = (try? JSONDecoder().decode(SSHConfigurationAPIError.self, from: data).error) ?? L10n("SSH 配置请求失败")
            throw NSError(domain: "SSHWorkspace", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
        }
        return try JSONDecoder().decode(T.self, from: data)
    }
}

/// A single source of connection parameters; selecting either input clears the other.
struct SSHConnectionInput {
    private(set) var command = ""
    private(set) var alias = ""
    var canInspect: Bool { !command.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !alias.isEmpty }

    mutating func enterCommand(_ value: String) {
        command = value
        alias = ""
    }

    mutating func selectAlias(_ value: String) {
        alias = value
        command = ""
    }
}

/// Local configuration only. Saving does not connect, copy a repository, or start an Agent.
struct SSHWorkspaceSetupView: View {
    @Binding var workspaceId: String?
    var hostSetup = false
    var initialConnection: String? = nil
    @State private var backendStatus: String?
    @Environment(\.dismiss) private var dismiss
    @State private var connections: [SSHConnectionResource] = []
    @State private var aliases: [String] = []
    @State private var selectedConnection = ""
    @State private var input = SSHConnectionInput()
    private var command: String { input.command }
    private var selectedAlias: String { input.alias }
    @State private var selectedFingerprint = ""
    @State private var rootPath = ""
    @State private var connectionLabel = ""
    @State private var inspection: SSHHostInspection?
    @State private var errorMessage: String?
    @State private var testSucceeded = false
    @State private var isBusy = false
    @State private var operation: Task<Void, Never>?
    var client: any SSHWorkspaceAPI = SSHWorkspaceHTTPClient()

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(hostSetup ? L10n("SSH 项目主机") : L10n("SSH 远程 Workspace")).font(.title3.bold())
            Form {
                connectionForm
                if !connections.isEmpty {
                Picker(L10n("SSH 连接"), selection: $selectedConnection) {
                    Text(L10n("请选择连接")).tag("")
                    ForEach(connections) { connection in
                        Text("\(connection.label) · \(connection.hostAlias)").tag(connection.connectionId)
                    }
                }
                .accessibilityIdentifier("ssh.workspace.connection")
                }
                if !hostSetup {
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
                if let backendStatus { Text(backendStatus) }
            } else {
                Text(L10n("保存仅记录本机配置。尚未验证远端仓库、Provider 工具路由和进程管理，暂不能用于项目执行。"))
                    .font(.callout).foregroundStyle(.secondary)
                    .accessibilityIdentifier("ssh.workspace.availability")
            }
            if let errorMessage {
                Text(errorMessage).font(.callout).foregroundStyle(.red).textSelection(.enabled)
            }
            HStack {
                if isBusy { ProgressView().controlSize(.small) }
                Spacer()
                Button(L10n("取消")) { operation?.cancel(); dismiss() }
                    .keyboardShortcut(.cancelAction)
                if hostSetup {
                    Button(L10n("测试主机连接")) { run(checkBackend) }
                        .disabled(isBusy || selectedConnection.isEmpty)
                } else {
                    Button(L10n("保存配置")) { run(saveWorkspace) }
                        .keyboardShortcut(.defaultAction)
                        .disabled(isBusy || selectedConnection.isEmpty || !rootPath.hasPrefix("/"))
                        .accessibilityIdentifier("ssh.workspace.save")
                }
            }
        }
        .padding(16)
        .frame(width: 520)
        .task { await loadConnections() }
        .onDisappear { operation?.cancel() }
        .onChange(of: selectedConnection) { _, _ in backendStatus = nil }
        .onChange(of: selectedFingerprint) { _, _ in testSucceeded = false; errorMessage = nil }
        .onChange(of: selectedAlias) { _, _ in inspection = nil; selectedFingerprint = "" }
    }

    @MainActor private func checkBackend() async throws {
        struct Health: Decodable { let ready: Bool; let version: String }
        backendStatus = nil
        let health: Health = try await SSHWorkspaceHTTPClient().request("ssh/connections/backend-health",
            input: ["connectionId": selectedConnection])
        backendStatus = health.ready ? "Corptie " + health.version + " · " + L10n("主机已就绪") : L10n("主机正在初始化")
    }

    private var connectionForm: some View {
        VStack(alignment: .leading, spacing: 10) {
            TextField(L10n("SSH 命令"), text: Binding(get: { input.command }, set: { input.enterCommand($0); invalidateSelection() }), prompt: Text("ssh -p 22 user@host"))
                .accessibilityIdentifier("ssh.connection.command")
            Picker(L10n("或选择 OpenSSH Host"), selection: Binding(get: { input.alias }, set: { input.selectAlias($0); invalidateSelection() })) {
                Text(L10n("请选择 Host")).tag("")
                ForEach(aliases, id: \.self) { Text($0).tag($0) }
            }
            .controlSize(.small)
            .accessibilityIdentifier("ssh.connection.alias")
            if aliases.isEmpty {
                Text(L10n("未找到本机 Host 别名，可在上方输入 SSH 命令。"))
                    .font(.caption).foregroundStyle(.secondary)
            }
            Text(command.isEmpty ? L10n("当前使用本机 Host 配置") : L10n("当前使用 SSH 命令；不会使用别名配置"))
                .font(.caption).foregroundStyle(.secondary)
            Button(L10n("读取目标与主机指纹")) { run(inspectAlias) }
                .disabled(!input.canInspect)
            Text(L10n("命令目标须放在最后，例如 ssh -p 2222 user@host。读取新主机指纹可能连接远端，请核验后保存。"))
                .font(.caption).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            if let inspection {
                Text("\(inspection.target.user)@\(inspection.target.hostname):\(inspection.target.port)")
                    .font(.callout).textSelection(.enabled)
                Picker(L10n("固定主机公钥"), selection: $selectedFingerprint) {
                    ForEach(inspection.keys) { key in
                        Text("\(key.algorithm) · \(key.fingerprint)").tag(key.fingerprint)
                    }
                }
                Button(L10n("测试连接")) {
                    run {
                        testSucceeded = false
                        try await client.testConnection(source: connectionSource, fingerprint: selectedFingerprint)
                        testSucceeded = true
                    }
                }
                .disabled(selectedFingerprint.isEmpty)
                .accessibilityIdentifier("ssh.connection.test")
                if testSucceeded { Text(L10n("SSH 登录测试成功")).font(.callout) }
                TextField(L10n("连接名称"), text: $connectionLabel)
                Button(L10n("确认指纹并连接")) { run(registerConnection) }
                    .disabled(selectedFingerprint.isEmpty || connectionLabel.trimmingCharacters(in: .whitespaces).isEmpty)
            }
        }
        .padding(.vertical, 8)
    }

    private var connectionSource: String {
        selectedAlias.isEmpty ? command.trimmingCharacters(in: .whitespacesAndNewlines) : selectedAlias
    }

    private func invalidateSelection() {
        testSucceeded = false
        connectionLabel = ""
        inspection = nil
        selectedFingerprint = ""
        selectedConnection = ""
        errorMessage = nil
    }

    private func run(_ action: @escaping @MainActor () async throws -> Void) {
        guard !isBusy else { return }
        isBusy = true
        errorMessage = nil
        operation = Task { @MainActor in
            defer { isBusy = false }
            do { try await action() }
            catch is CancellationError { }
            catch { if !Task.isCancelled { errorMessage = error.localizedDescription } }
        }
    }

    @MainActor private func loadConnections() async {
        isBusy = true
        defer { isBusy = false }
        do {
            let envelope = try await client.listConnections()
            connections = envelope.connections
            aliases = envelope.aliases
            if selectedConnection.isEmpty {
                selectedConnection = connections.first { $0.connectionId == initialConnection }?.connectionId ?? connections.first?.connectionId ?? ""
            }
        } catch { if !Task.isCancelled { errorMessage = error.localizedDescription } }
    }

    @MainActor private func inspectAlias() async throws {
        testSucceeded = false
        let result: SSHHostInspection
        if command.isEmpty { result = try await client.inspectAlias(selectedAlias) }
        else { result = try await client.inspectCommand(command) }
        inspection = result
        selectedFingerprint = result.keys.first?.fingerprint ?? ""
        connectionLabel = result.hostAlias
    }

    @MainActor private func registerConnection() async throws {
        let envelope: SSHConnectionEnvelope
        if command.isEmpty {
            envelope = try await client.registerConnection(alias: selectedAlias, label: connectionLabel, fingerprint: selectedFingerprint)
        } else {
            envelope = try await client.registerCommand(command, label: connectionLabel, fingerprint: selectedFingerprint)
        }
        connections.removeAll { $0.connectionId == envelope.connection.connectionId }
        connections.append(envelope.connection)
        selectedConnection = envelope.connection.connectionId
    }

    @MainActor private func saveWorkspace() async throws {
        let registration = try await client.registerWorkspace(connectionId: selectedConnection, rootPath: rootPath)
        await EntityAPIClient.shared.refreshWorkspaces()
        workspaceId = registration.workspace.workspaceId
        dismiss()
    }
}
