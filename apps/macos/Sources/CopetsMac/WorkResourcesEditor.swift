import SwiftUI
import AppKit
import CorptieConversation

// 创建页（ProjectCreateView）与详情编辑页（ProjectDetailView）复用。
//
// - Workspace：已选列表 + 加号（普通目录可直接使用，Git 是可选能力）
struct ProjectResourcesEditor: View {
    @ObservedObject private var client = EntityAPIClient.shared

    @Binding var workspaceId: String?
    var editingProjectId: String? = nil
    var compact = false

    @State private var workspaceError: String?
    @State private var pendingWorkspaceRegistration: WorkspaceRegistrationEnvelope?
    @State private var showGitInitializationConfirmation = false
    var body: some View {
        Group {
            if compact {
                compactResources
            } else {
                workspaceSection
            }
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
            }
        }
    }

    private var compactResources: some View {
        let path = selectedWorkspace?.rootPath
        return Menu {
            Button(L10n("本机文件夹"), action: chooseWorkspace)
            if workspaceId != nil {
                Button(L10n("移除文件夹")) { workspaceId = nil }
            }
        } label: {
            Label(path.map { ($0 as NSString).lastPathComponent } ?? L10n("本机文件夹"), systemImage: "folder")
                .frame(height: 25)
        }
        .corptieMenuStyle()
        .help(path ?? L10n("选择项目使用的文件夹"))
        .lineLimit(1)
        .truncationMode(.middle)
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
                    Button(L10n("更换文件夹"), action: chooseWorkspace).buttonStyle(.corptieAction)
                } else {
                    Button(L10n("本机文件夹"), action: chooseWorkspace).buttonStyle(.corptieAction)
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
                    // A Git directory can host one project per maintenance branch.
                    workspaceId = registration.workspace.workspaceId
                case .success(let registration):
                    await client.refreshProjects()
                    if let owner = client.projects.first(where: {
                        $0.workspaceId == registration.workspace.workspaceId && $0.id != editingProjectId
                    }) {
                        workspaceError = L10nFormat(
                            "该普通文件夹已属于项目“%@”，请选择其他文件夹。",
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
            workspaceId = registration.workspace.workspaceId
        case .failure(let message):
            workspaceError = message
        }
    }

    private func resourceRow(label: String, icon: String, onRemove: @escaping () -> Void) -> some View {
        HStack(spacing: 6) {
            Label(label, systemImage: icon)
                .font(.callout)
            Spacer()
            Button(action: onRemove) {
                Image(systemName: "xmark.circle.fill")
                    .foregroundStyle(.secondary)
            }
            .buttonStyle(.corptieShaped)
        }
        .padding(.vertical, 1)
    }
}
