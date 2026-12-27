import SwiftUI
import CorptieConversation
import UniformTypeIdentifiers
import CorptieClientCore
import Combine

// Project 详情/编辑页。

struct ProjectDetailView: View {
    @ObservedObject private var client = EntityAPIClient.shared
    @Environment(\.dismiss) private var dismiss
    let project: Project

    @State private var name: String
    @State private var detail: String
    @State private var tagsText: String
    @State private var showAdvanced = false
    @State private var workspaceId: String?
    @State private var contributorRoleIds = Set<String>()
    @State private var isSaving = false
    @State private var saveError: String?
    @State private var showDeleteConfirm = false
    @State private var assistRoleId: String?
    @State private var localState: ClientProjectLocalState?
    @State private var automation: ProjectAutomationDraft
    @State private var canManageAutomation = false
    @State private var online = DesktopTaskSessionDeletion.available
    @State private var localStateUnavailable = false
    @State private var loadedDetails = false
    private var scoped: Bool { ClientWorkspaceScope.isScoped(project.id) }
    private var target: RemoteProjectTarget? { AppStateStore.shared.deviceProjects.target(project.id) }

    init(project: Project) {
        self.project = project
        _name = State(initialValue: project.name)
        _automation = State(initialValue: ProjectAutomationDraft(project.sessionAutomation))
        _detail = State(initialValue: project.description)
        _tagsText = State(initialValue: project.tags.joined(separator: ", "))
        _workspaceId = State(initialValue: project.workspaceId)
        _contributorRoleIds = State(initialValue: Set(project.contributorRoleIds))
    }

    var body: some View {
        VStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    Text(L10n("编辑项目"))
                        .font(.title3.bold())

                    if !scoped {
                        HStack(spacing: 12) {
                            projectAvatar
                            Button(L10n("选择头像")) { chooseAvatar() }.buttonStyle(.corptieAction)
                            if currentAvatarPath != nil {
                                Button(L10n("清除头像")) {
                                    Task { await client.clearProjectAvatar(projectId: project.id) }
                                }
                                .buttonStyle(.corptieAction)
                            }
                        }
                    }

                    field(L10n("名称 *")) {
                        VStack(alignment: .leading, spacing: 4) {
                            TextField(L10n("项目名称"), text: $name)
                            EntityNameValidationMessage(value: name)
                        }
                    }
                    field(L10n("描述")) {
                        TextEditor(text: $detail)
                            .font(.body)
                            .frame(height: 70)
                            .scrollContentBackground(.hidden)
                            .padding(6)
                            .corptieFieldBackground()
                    } trailing: {
                        if !scoped { AgentAssistButton(fieldLabel: "描述", text: $detail, selectedRoleId: $assistRoleId, context: "项目名称：\(name)") }
                    }
                    Divider()

                    if !scoped {
                        ProjectResourcesEditor(
                            workspaceId: $workspaceId,
                            contributorRoleIds: $contributorRoleIds,
                            editingProjectId: project.id
                        )
                    }

                    if workspaceId != project.workspaceId {
                        Text(L10n("保存后，新会话使用所选文件夹。已有会话继续使用原目录，原文件保留在原处。"))
                            .font(.callout)
                    } else {
                        ProjectGitSettingsButton(projectID: target?.id ?? project.id, name: project.name,
                            branch: client.projects.first(where: { $0.id == project.id })?.maintenanceBranch ?? project.maintenanceBranch,
                            api: {
                                if scoped {
                                    guard let target else { throw ClientConnectionError.invalidCredential }
                                    return ClientProjectGitAPI(transport: target.transport)
                                }
                                return ClientProjectGitAPI(transport: CorptieAppEnvironment.backendTransport, route: .desktop)
                            }) { event, next in
                            OperationNotificationManager.shared.complete(event)
                            if !scoped, next != nil { Task { await client.refreshProjects() } }
                        }
                        .disabled(isSaving)
                        ProjectSessionAutomationSettings(name: name, draft: $automation,
                            canManage: !scoped || canManageAutomation, online: online && (!scoped || target != nil))
                        HStack {
                            Text(L10n(localState?.titleKey ?? (localStateUnavailable ? "本地目录需要检查" : "正在检查本地目录…")))
                                .font(.caption).foregroundStyle(.secondary)
                            Spacer()
                            Button(L10n("修复本地目录")) {
                                let id = project.id
                                if BackgroundTaskCenter.shared.start(id: "project-local-state:\(id)", title: L10n("修复本地目录"), operation: {
                                    do {
                                        _ = try await client.projectLocalState(projectId: id, repair: true)
                                        OperationNotificationManager.shared.complete(.init(category: .environment,
                                            outcome: .succeeded, name: L10n("修复本地目录")))
                                        return .success(L10n("本地目录已就绪"))
                                    } catch {
                                        OperationNotificationManager.shared.complete(.init(category: .environment,
                                            outcome: .errorOutcome(error), name: L10n("修复本地目录")))
                                        return .failure(error.localizedDescription)
                                    }
                                }) { dismiss() }
                            }
                            .buttonStyle(.corptieAction)
                            .disabled(localState?.isReady == true || (localState == nil && !localStateUnavailable))
                            .accessibilityIdentifier("project.local-state.repair")
                        }
                    }
                    if let saveError {
                        Text(saveError).foregroundStyle(.red)
                    }

                    if !scoped {
                        DisclosureGroup(L10n("Project Memories")) {
                            MemoryManagementView(scope: .owner(type: "project", id: project.id))
                                .frame(height: 300)
                                .padding(.top, 8)
                        }

                        Divider()

                        Button(L10n("在资源管理中查看")) {
                            AppTabRouter.shared.openResource(.init(id: "", projectId: project.id))
                            dismiss()
                        }
                        .buttonStyle(.corptieAction)
                    }

                    DisclosureGroup(L10n("高级选项"), isExpanded: $showAdvanced) {
                        VStack(alignment: .leading, spacing: 12) {
                            field(L10n("标签（逗号分隔）")) {
                                TextField(L10n("如：后端, 重构, 性能"), text: $tagsText)
                            }
                        }
                        .padding(.top, 4)
                    }
                }
                .padding(24)
            }

            Divider()

            HStack {
                Button {
                    showDeleteConfirm = true
                } label: {
                    Label(L10n("删除"), systemImage: "trash")
                        .foregroundStyle(.red)
                }
                .buttonStyle(.corptieAction)
                Spacer()
                Button(L10n("取消")) { dismiss() }.buttonStyle(.corptieInline)
                Button(L10n("保存")) {
                    save()
                }
                .buttonStyle(.corptiePrimary)
                .keyboardShortcut(.defaultAction)
                .disabled(!canSaveName || !online || (scoped && (!loadedDetails || target == nil)))
            }
            .padding(16)
        }
        .disabled(isSaving || (scoped && !loadedDetails && saveError == nil))
        .frame(width: 620, height: 680)
        .onReceive(BackendClient.shared.$isOnline.combineLatest(BackendClient.shared.$storeReady)) {
            online = $0.0 && $0.1
        }
        .task(id: online && (!scoped || target != nil)) {
            guard online else { return }
            if scoped {
                do {
                    guard let target else { throw ClientConnectionError.invalidCredential }
                    let management = try await ClientSessionAPI(transport: target.transport).projectManagement(projectId: target.id)
                    let item = management.project
                    guard item.id == target.id, !Task.isCancelled else { throw ClientConnectionError.invalidResponse }
                    canManageAutomation = management.actions.manageAutomation.available
                    if automation.change == nil { automation = ProjectAutomationDraft(item.sessionAutomation) }
                    if !loadedDetails {
                        detail = item.description
                        tagsText = (item.tags ?? []).joined(separator: ", ")
                    }
                    saveError = nil
                    loadedDetails = true
                } catch { saveError = error.localizedDescription; return }
            }
            do { localState = try await client.projectLocalState(projectId: project.id) }
            catch is CancellationError { return }
            catch { localStateUnavailable = true }
        }
        .alert(L10n("删除项目"), isPresented: $showDeleteConfirm) {
            Button(L10n("删除"), role: .destructive) {
                Task {
                    if await client.deleteProject(projectId: project.id) { dismiss() }
                    else { saveError = client.errorMessage }
                }
            }
            Button(L10n("取消"), role: .cancel) {}
        } message: {
            Text(L10nFormat("Delete “%@”? All of its CorptieTasks will be deleted. This action cannot be undone.", project.displayName))
        }
    }

    private func save() {
        guard canSaveName, !isSaving else { return }
        isSaving = true
        saveError = nil

        let tags = tagsText
            .split(separator: ",")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }

        Task {
            let updatedProject = await client.updateProject(
                projectId: project.id,
                name: name == project.name ? nil : name,
                description: detail,
                tags: tags,
                workspaceId: workspaceId == project.workspaceId ? nil : workspaceId,
                contributorRoleIds: scoped ? nil : Array(contributorRoleIds),
                sessionAutomation: automation.change
            )
            isSaving = false
            if updatedProject != nil {
                dismiss()
            } else {
                saveError = client.errorMessage
            }
        }
    }

    private var canSaveName: Bool {
        name == project.name || EntityNamePolicy.isValid(name)
    }

    private var currentAvatarPath: String? {
        client.projects.first(where: { $0.id == project.id })?.avatarPath ?? project.avatarPath
    }

    private var projectAvatar: some View {
        ObjectiveAvatarView(
            objectiveID: project.id,
            name: name,
            avatarPath: currentAvatarPath,
            size: 52
        )
    }

    private func chooseAvatar() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        panel.allowedContentTypes = AvatarImageSupport.allowedContentTypes
        if panel.runModal() == .OK, let url = panel.url {
            Task { await client.setProjectAvatar(projectId: project.id, sourcePath: url.path) }
        }
    }

    private func field(_ label: String, @ViewBuilder content: () -> some View, @ViewBuilder trailing: () -> some View = { EmptyView() }) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                Text(label)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                trailing()
                Spacer()
            }
            content()
        }
    }
}
