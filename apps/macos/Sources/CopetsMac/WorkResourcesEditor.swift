import SwiftUI
import AppKit
import CorptieConversation

// Project 资源编辑器（唯一 Workspace / Contributor Agent）。
// 创建页（ProjectCreateView）与详情编辑页（ProjectDetailView）复用。
//
// - Workspace：已选列表 + 加号（普通目录可直接使用，Git 是可选能力）
// - Contributor Agent：已分配列表 + 加号（AgentPickerView 弹窗，可搜索/新建/选择已有）
struct ProjectResourcesEditor: View {
    @ObservedObject private var client = EntityAPIClient.shared

    @Binding var workspaceId: String?
    @Binding var contributorRoleIds: Set<String>
    var editingProjectId: String? = nil

    @State private var showAgentPicker = false
    @State private var workspaceError: String?
    @State private var pendingWorkspaceRegistration: WorkspaceRegistrationEnvelope?
    @State private var showGitInitializationConfirmation = false
    var onSelectRemoteHost: ((ProjectDevice) -> Void)? = nil
    @State private var hosts: [ProjectDevice] = []
    @State private var selectingDevice = false
    @State private var loadingDevices = false
    @State private var hostsError: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            workspaceSection
            agentSection
        }
        .sheet(isPresented: $showAgentPicker) {
            RolePickerView(selectedIds: $contributorRoleIds)
        }
        .sheet(isPresented: $selectingDevice) {
            VStack(alignment: .leading, spacing: 12) {
                Text(L10n("选择远端设备")).font(.headline)
                if loadingDevices { ProgressView() }
                else {
                    List(hosts) { host in
                        Button(host.label) {
                            selectingDevice = false
                            onSelectRemoteHost?(host)
                        }
                    }
                    if let hostsError { Text(hostsError).foregroundStyle(.red) }
                    else if hosts.isEmpty { Text(L10n("暂无可用的远端设备")) }
                }
                HStack {
                    Button(L10n("刷新")) { Task { await loadHosts() } }.disabled(loadingDevices)
                    Spacer()
                    Button(L10n("取消")) { selectingDevice = false }
                }
            }
            .padding().frame(width: 420, height: 300)
            .task { await loadHosts() }
        }
        .alert(L10n("无法添加 Workspace"), isPresented: Binding(
            get: { workspaceError != nil },
            set: { if !$0 { workspaceError = nil } }
        )) {
            Button(L10n("确定"), role: .cancel) {}
        } message: {
            Text(workspaceError ?? "")
        }
        .confirmationDialog(
            L10n("初始化 Git 仓库？"),
            isPresented: $showGitInitializationConfirmation,
            presenting: pendingWorkspaceRegistration
        ) { registration in
            Button(L10n("直接使用，不启用 Git")) {
                workspaceId = registration.workspace.workspaceId
                pendingWorkspaceRegistration = nil
            }
            Button(L10n("初始化 Git 后使用")) {
                let path = registration.workspace.canonicalRootPath
                pendingWorkspaceRegistration = nil
                Task { await initializeAndAddWorkspace(at: path) }
            }
            Button(L10n("取消"), role: .cancel) {
                pendingWorkspaceRegistration = nil
            }
        } message: { registration in
            Text(L10nFormat("“%@”不是 Git 仓库。办公类项目可以直接使用；需要代码版本管理时也可以现在初始化 Git。", registration.workspace.rootPath))
        }
        .onAppear {
            Task {
                await client.refreshWorkspaces()
                await client.refreshRepositories()
                if client.projects.isEmpty { await client.refreshProjects() }
                if client.roles.isEmpty { await client.refreshRoles() }
            }
        }
    }

    // MARK: - Workspace

    private var workspaceSection: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(L10n("文件空间（Workspace）"))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Spacer()
                if editingProjectId != nil {
                    Button(L10n("更换文件夹"), action: chooseWorkspace)
                } else {
                    Menu {
                        Button(L10n("本机文件夹"), action: chooseWorkspace)
                        if onSelectRemoteHost != nil {
                            Button(L10n("通过远端设备添加")) { selectingDevice = true }
                        }
                    } label: {
                        Image(systemName: "plus.circle")
                    }
                    .menuStyle(.borderlessButton)
                    .fixedSize()
                    .accessibilityLabel(L10n("选择 Workspace"))
                    .help(L10n("选择 Workspace"))
                }
            }
            if selectedRepository == nil && workspaceId == nil {
                Text(L10n("尚未选择文件空间"))
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .padding(.vertical, 2)
            } else {
                VStack(alignment: .leading, spacing: 2) {
                    if let repo = selectedRepository {
                        if editingProjectId == nil {
                            resourceRow(label: repo.name, icon: "shippingbox") { workspaceId = nil }
                        } else {
                            Label(repo.name, systemImage: "shippingbox")
                        }
                    }
                    if selectedRepository == nil, let id = workspaceId {
                        let label = selectedWorkspace?.rootPath ?? id
                        if editingProjectId == nil {
                            resourceRow(label: label, icon: "folder") { workspaceId = nil }
                        } else {
                            DirectoryPathLabel(label)
                        }
                    }
                    if let location = selectedWorkspace?.location {
                        Label("\(location.hostLabel) · \(location.connectionStatusText)", systemImage: "network")
                            .font(.caption).foregroundStyle(.secondary)
                        if !location.executionSupported {
                            Text(L10n("远端执行尚未验证，暂不能创建项目。"))
                                .font(.caption).foregroundStyle(.secondary)
                        }
                        if let workspaceId {
                            SSHWorkspaceInspectionView(workspaceId: workspaceId, location: location)
                                .id(workspaceId)
                        }
                    }
                }
            }
        }
    }

    @MainActor private func loadHosts() async {
        guard !loadingDevices else { return }
        loadingDevices = true
        defer { loadingDevices = false }
        do {
            hosts = try await ProjectDevice.available()
            hostsError = nil
        } catch {
            if !Task.isCancelled { hostsError = error.localizedDescription }
        }
    }

    private var selectedRepository: GitRepository? {
        client.repositories.first { $0.workspaceId == workspaceId }
    }

    private var selectedWorkspace: WorkspaceResource? {
        client.workspaces.first { $0.workspaceId == workspaceId }
    }

    private func chooseWorkspace() {
        if let url = LocalDirectoryPicker.choose(prompt: "添加", message: "选择项目使用的文件夹").first {
            WorkspaceAccessStore.shared.authorize(url)
            Task {
                switch await client.registerWorkspace(path: url.path) {
                case .success(let registration) where registration.gitCapability == "ready":
                    await acceptWorkspace(registration.workspace)
                case .success(let registration):
                    await client.refreshProjects()
                    if let owner = client.projects.first(where: {
                        $0.workspaceId == registration.workspace.workspaceId && $0.id != editingProjectId
                    }) {
                        workspaceError = L10nFormat(
                            "该文件夹已属于项目“%@”。每个 Workspace 只能绑定一个项目，请选择其他文件夹。",
                            owner.name
                        )
                        return
                    }
                    pendingWorkspaceRegistration = registration
                    showGitInitializationConfirmation = true
                case .failure(let message):
                    workspaceError = message
                }
            }
        }
    }

    private func initializeAndAddWorkspace(at path: String) async {
        switch await client.registerWorkspace(path: path, initializeGit: true) {
        case .success(let registration):
            await acceptWorkspace(registration.workspace)
        case .failure(let message):
            workspaceError = message
        }
    }

    private func acceptWorkspace(_ workspace: WorkspaceResource) async {
        await client.refreshProjects()
        if let owner = client.projects.first(where: { $0.workspaceId == workspace.workspaceId && $0.id != editingProjectId }) {
            workspaceError = L10nFormat(
                "该文件夹已属于项目“%@”。每个 Workspace 只能绑定一个项目，请选择其他文件夹。",
                owner.name
            )
            return
        }
        workspaceId = workspace.workspaceId
    }

    // MARK: - Contributor Agent

    private var agentSection: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(L10n("Contributor Role"))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Spacer()
                Button(action: { showAgentPicker = true }) {
                    Image(systemName: "plus.circle")
                }
                .buttonStyle(.borderless)
                .help(L10n("分配角色"))
            }
            if selectedRoles.isEmpty && unresolvedAgentIds.isEmpty {
                Text(L10n("尚未分配角色"))
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .padding(.vertical, 2)
            } else {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(selectedRoles) { agent in
                        resourceRow(label: agent.name, icon: agent.isPlatformAssistant ? "sparkles" : "person") {
                            contributorRoleIds.remove(agent.roleId)
                        }
                    }
                    ForEach(unresolvedAgentIds, id: \.self) { id in
                        resourceRow(label: id, icon: "exclamationmark.triangle") {
                            contributorRoleIds.remove(id)
                        }
                    }
                }
            }
        }
    }

    private var selectedRoles: [Role] {
        client.roles.filter { contributorRoleIds.contains($0.roleId) }
    }

    private var unresolvedAgentIds: [String] {
        let assignable = Set(client.roles.map(\.roleId))
        return contributorRoleIds.filter { !assignable.contains($0) }.sorted()
    }

    // MARK: - 通用行

    private func resourceRow(label: String, icon: String, onRemove: @escaping () -> Void) -> some View {
        HStack(spacing: 6) {
            Label(label, systemImage: icon)
                .font(.callout)
            Spacer()
            Button(action: onRemove) {
                Image(systemName: "xmark.circle.fill")
                    .foregroundStyle(.secondary)
            }
            .buttonStyle(.borderless)
        }
        .padding(.vertical, 1)
    }
}

// 单个可多选资源条目（关联 Project 多选用）
private struct ResourceOption: Identifiable {
    let id: String
    let label: String
    let icon: String
}

// 多选区块：标题 + 复选框式选项列表 + 空状态提示
private struct MultiSelectSection: View {
    let title: String
    let options: [ResourceOption]
    @Binding var selection: Set<String>
    let emptyText: String

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title)
                .font(.caption)
                .foregroundStyle(.secondary)
            if options.isEmpty {
                Text(emptyText)
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .padding(.vertical, 2)
            } else {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(options) { option in
                        HStack(spacing: 6) {
                            Image(systemName: selection.contains(option.id) ? "checkmark.square.fill" : "square")
                                .foregroundStyle(selection.contains(option.id) ? Color.accentColor : Color.secondary)
                            Label(option.label, systemImage: option.icon)
                                .font(.callout)
                            Spacer()
                        }
                        .contentShape(Rectangle())
                        .onTapGesture {
                            if selection.contains(option.id) { selection.remove(option.id) }
                            else { selection.insert(option.id) }
                        }
                        .padding(.vertical, 1)
                    }
                }
            }
        }
    }
}
