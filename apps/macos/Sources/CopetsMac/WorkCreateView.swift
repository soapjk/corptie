import SwiftUI
import CorptieConversation
import CorptieClientCore
import UniformTypeIdentifiers

// Project 创建弹窗：可选名称、Workspace、维护分支与 Contributor Agent。

struct ProjectCreateView: View {
    var isFirstRun = false
    var dismissOnCreated = true
    var initialHost: ProjectDevice?
    var onCancel: (() -> Void)? = nil
    var onCreated: (Project) -> Void = { _ in }
    @State private var route: BackendTransport?
    @State private var options: ClientProjectCreationOptions?
    @State private var remoteRoles: Set<String> = []
    @State private var pickingRemoteRoles = false
    @State private var remotePath: String?
    @State private var directoryError: String?
    @State private var pickingDirectory = false
    @State private var remoteError: String?
    @State private var attempt = 0
    @State private var remoteRequest: ClientProjectCreation?
    @State private var localRequest: DesktopProjectCreation?
    @State private var gitState = ProjectGitCreationState()
    @State private var isCreating = false
    @State private var creationError: String?

    @ObservedObject private var client = EntityAPIClient.shared
    @ObservedObject private var directory = AppStateStore.shared.deviceProjects
    @Environment(\.dismiss) private var dismiss

    @State private var editedName: String?
    @State private var detail = ""
    @State private var tagsText = ""
    @State private var showAdvanced = false
    @State private var workspaceId: String?
    @State private var remoteHost: ProjectDevice?
    @State private var editedRoleIds: Set<String>?
    @State private var avatarSourcePath: String?
    @State private var creationId = "project:\(UUID().uuidString.lowercased())"

    private var selectedWorkspace: WorkspaceResource? {
        client.workspaces.first { $0.workspaceId == workspaceId }
    }

    private var gitSource: ProjectGitCreationState.Source? {
        if let remoteHost {
            guard let remotePath, route != nil else { return nil }
            return .init(device: remoteHost.id, location: .directory(remotePath))
        }
        return workspaceId.map { .init(device: "local", location: .workspace($0)) }
    }

    private var name: String { editedName ?? "" }
    private var usesDefaultName: Bool { name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var submittedName: String {
        if !usesDefaultName { return name }
        // Only older hosts need a client-generated, validated title.
        return gitState.usesLegacyCreation(for: gitSource)
            ? EntityTitlePolicy.generatedDefault(suggestedName, fallback: "Project") : ""
    }

    private var suggestedName: String {
        if let value = gitState.defaultName(for: gitSource), !value.isEmpty {
            return value
        }
        if remoteHost != nil {
            guard let remotePath else { return "" }
            return EntityTitlePolicy.generatedDefault((remotePath as NSString).lastPathComponent, fallback: "Project")
        }
        guard let workspace = selectedWorkspace,
              let folder = (workspace.location?.rootPath ?? workspace.rootPath).split(separator: "/").last
        else { return "" }
        return EntityTitlePolicy.generatedDefault(String(folder), fallback: "Project")
    }

    private var contributorRoleIds: Set<String> {
        if remoteHost != nil { return remoteRoles }
        if let editedRoleIds { return editedRoleIds }
        let available = client.roles.filter { $0.status == "available" }
        if available.count == 1, let role = available.first {
            return [role.roleId]
        }
        return []
    }

    var body: some View {
        projectForm
            .task(id: attempt) {
                if attempt == 0, let initialHost { changeDevice(initialHost); return }
                guard let remoteHost, directory.includesDevice(remoteHost) else { return }
                do {
                    let connection: BackendTransport
                    if let cached = directory.connection(to: remoteHost) { connection = cached }
                    else { connection = try await remoteHost.connect() }
                    try Task.checkCancellation()
                    let result = try await ClientSessionAPI(transport: connection).projectCreationOptions()
                    try Task.checkCancellation()
                    options = result
                    route = connection
                    if result.roles.count == 1, let role = result.roles.first {
                        remoteRoles = [role.id]
                    }
                } catch {
                    if !Task.isCancelled { remoteError = error.localizedDescription }
                }
            }
    }

    private func changeDevice(_ host: ProjectDevice?) {
        remoteHost = host
        remoteRoles = []
        pickingRemoteRoles = false
        remotePath = nil
        directoryError = nil
        route = nil
        options = nil
        remoteError = nil
        creationError = nil
        remoteRequest = nil
        gitState = .init()
        attempt += 1
    }

    @ViewBuilder private var remoteResources: some View {
        if let remoteError {
            Text(remoteError).foregroundStyle(.red).font(.caption).textSelection(.enabled)
            Button(L10n("重试")) { changeDevice(remoteHost) }.buttonStyle(.corptieAction)
        } else if let route, let options {
            if options.directoryBrowsing == false {
                Text(L10n("此设备不支持目录浏览")).foregroundStyle(.red)
            } else {
                Button { pickingDirectory = true } label: {
                    Label(remotePath.map { ($0 as NSString).lastPathComponent } ?? L10n("选择远端目录"),
                          systemImage: "folder").lineLimit(1).frame(height: 25)
                }
                .buttonStyle(.corptieAttribute)
                .sheet(isPresented: $pickingDirectory) {
                    RemoteDirectoryPicker(api: ClientSessionAPI(transport: route),
                        roots: options.directoryRoots ?? [], initial: remotePath) {
                        if remotePath != $0 { gitState = .init() }
                        remotePath = $0
                        directoryError = nil
                        creationError = nil
                    }
                }
                if options.roles.isEmpty {
                    Text(L10n("此设备没有可用 BOT")).foregroundStyle(.red)
                } else {
                    let first = options.roles.first { remoteRoles.contains($0.id) }?.name ?? L10n("项目 BOT")
                    Button { pickingRemoteRoles = true } label: {
                        Label(projectRoleSummary(first: first, count: remoteRoles.count),
                              systemImage: "person").lineLimit(1).frame(height: 25)
                    }
                    .buttonStyle(.corptieAttribute)
                    .conversationCard(isPresented: $pickingRemoteRoles) {
                        List(options.roles) { role in
                            Toggle(role.name, isOn: Binding(get: { remoteRoles.contains(role.id) }, set: { enabled in
                                if enabled { remoteRoles.insert(role.id) } else { remoteRoles.remove(role.id) }
                            }))
                        }
                        .frame(width: 260, height: CGFloat(min(options.roles.count, 8)) * 32 + 16)
                    }
                }
            }
        } else {
            ProgressView(L10n("正在连接设备…")).controlSize(.small)
        }
    }

    private var attributes: some View {
        HStack(spacing: 8) {
            ProjectDeviceMenu(selection: remoteHost) { host in
                if host != remoteHost { changeDevice(host) }
            }
            if !includesDestination {
                Text(L10n("请选择范围内的设备")).font(.caption).foregroundStyle(.secondary)
            } else if remoteHost == nil {
                ProjectResourcesEditor(
                    workspaceId: Binding(get: { workspaceId }, set: { next in
                        if next != workspaceId { gitState = .init(); creationError = nil }
                        workspaceId = next
                    }),
                    contributorRoleIds: Binding(get: { contributorRoleIds }, set: { editedRoleIds = $0 }),
                    compact: true
                )
            } else {
                remoteResources
            }
            if includesDestination, let gitSource {
                ProjectGitCreationFields(source: gitSource, state: $gitState, compact: true) {
                    if remoteHost != nil {
                        guard let route else { throw ClientConnectionError.invalidCredential }
                        return ClientProjectGitAPI(transport: route)
                    }
                    return ClientProjectGitAPI(transport: CorptieAppEnvironment.backendTransport, route: .desktop)
                }
            }
        }
        .truncationMode(.middle)
    }

    @ViewBuilder private var resourceDetails: some View {
        if let path = remoteHost == nil ? selectedWorkspace?.rootPath : remotePath {
            DirectoryPathLabel(path).foregroundStyle(.secondary)
        }
        if remoteHost == nil, let location = selectedWorkspace?.location, let workspaceId {
            Label("\(location.hostLabel) · \(location.connectionStatusText)", systemImage: "network")
            if !location.executionSupported {
                Text(L10n("远端执行尚未验证，暂不能创建项目。")).foregroundStyle(.red)
            }
            SSHWorkspaceInspectionView(workspaceId: workspaceId, location: location).id(workspaceId)
        }
        if contributorRoleIds.isEmpty && (remoteHost == nil || options?.roles.isEmpty == false) {
            Text(L10n("请至少选择一个 Contributor BOT；创建项目时会由其中一个 BOT 建立项目讨论。"))
                .foregroundStyle(.secondary)
        }
    }

    @ViewBuilder private var avatar: some View {
        if avatarSourcePath != nil && remoteHost == nil {
            projectAvatar(path: avatarSourcePath, size: 40)
        } else {
            Image(systemName: "shippingbox").font(.system(size: 21))
                .foregroundStyle(Color(nsColor: .windowBackgroundColor))
                .frame(width: 40, height: 40)
                .background(.primary, in: RoundedRectangle(cornerRadius: 10))
        }
    }

    private var projectIdentity: some View {
        HStack(alignment: .top, spacing: 14) {
            if !isFirstRun && remoteHost == nil {
                Menu {
                    Button(L10n("选择头像")) { chooseAvatar() }
                    if avatarSourcePath != nil {
                        Button(L10n("清除头像")) { avatarSourcePath = nil }
                    }
                } label: { avatar }
                .menuIndicator(.hidden)
                .corptieIconMenuStyle()
                .accessibilityLabel(L10n("选择头像"))
            } else {
                avatar.accessibilityHidden(true)
            }
            VStack(alignment: .leading, spacing: 8) {
                let suggestion = suggestedName
                TextField("", text: Binding(get: { name }, set: { editedName = $0 }),
                          prompt: Text(suggestion.isEmpty ? L10n("项目名称") : suggestion)
                            .foregroundColor(suggestion.isEmpty ? .secondary : .primary))
                    .font(.system(size: 25, weight: .semibold))
                    .frame(height: 40)
                    .accessibilityLabel(L10n("名称（可选）"))
                if !usesDefaultName { EntityNameValidationMessage(value: name) }
                TextField(L10n("添加项目描述…"), text: $detail, axis: .vertical)
                    .lineLimit(2...5)
                    .font(.system(size: 15))
                    .accessibilityLabel(L10n("描述"))
            }
            .textFieldStyle(.plain)
        }
    }

    private var advanced: some View {
        VStack(alignment: .leading, spacing: 12) {
            field(L10n("标签（逗号分隔）")) {
                TextField(L10n("如：后端, 重构, 性能"), text: $tagsText).corptieTextField()
            }
            if !isFirstRun {
                FormAssistPanel(
                    formType: .project,
                    promptHint: L10n("例如：统一三个创建页的一键填充体验，并确保生成内容可检查、可编辑。"),
                    currentValues: { ["name": name, "description": detail, "tags": tagsText] },
                    onApply: applyGeneratedFields
                )
            }
        }
    }

    private func cancel() {
        if let onCancel { onCancel() } else { dismiss() }
    }

    private var projectForm: some View {
        VStack(spacing: 0) {
            HStack {
                Text(L10n("创建项目")).font(.headline)
                Spacer()
                Button(action: cancel) { Image(systemName: "xmark").frame(width: 22, height: 22) }
                    .buttonStyle(.corptieInline)
                    .accessibilityLabel(L10n("取消"))
                    .disabled(isCreating)
            }
            .padding(.horizontal, 28).padding(.vertical, 18)

            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    projectIdentity.padding(.bottom, 20)
                    attributes
                    if includesDestination { resourceDetails.font(.caption) }
                    if directory.includesLocal && remoteHost == nil && showAdvanced {
                        Divider()
                        advanced
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 28).padding(.vertical, 12)
            }
            .disabled(isCreating)

            if let error = directoryError ?? creationError {
                Text(error).font(.caption).foregroundStyle(.red).textSelection(.enabled)
                    .lineLimit(3).help(error)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 28).padding(.bottom, 8)
            }
            Divider()
            HStack(spacing: 16) {
                if directory.includesLocal && remoteHost == nil {
                    Button { showAdvanced.toggle() } label: {
                        Label(L10n("高级选项"), systemImage: "slider.horizontal.3")
                    }
                    .buttonStyle(.corptieInline)
                    .disabled(isCreating)
                }
                Spacer()
                Button(L10n("取消"), action: cancel)
                    .buttonStyle(.corptieInline)
                    .keyboardShortcut(.cancelAction)
                    .disabled(isCreating)
                Button {
                    if let remoteHost { createRemote(remoteHost) }
                    else if isFirstRun { createFirstProject() }
                    else if create() { dismiss() }
                } label: {
                    HStack(spacing: 10) {
                        Text(L10n(isCreating ? "正在创建…" : "创建项目")).fontWeight(.medium)
                        Image(systemName: "return").font(.caption).accessibilityHidden(true)
                    }.padding(.horizontal, 6).frame(height: 28)
                }
                .buttonStyle(.corptiePrimary)
                .keyboardShortcut(.defaultAction)
                .disabled(!canCreate)
            }
            .padding(.horizontal, 28).padding(.vertical, 14)
        }
        .frame(minWidth: 360, idealWidth: 640, maxWidth: 640)
        .frame(idealHeight: showAdvanced && remoteHost == nil ? 540 : 350,
               maxHeight: showAdvanced && remoteHost == nil ? 540 : 350)
        .background(Color(nsColor: .windowBackgroundColor), in: RoundedRectangle(cornerRadius: 16))
        .overlay {
            if isFirstRun {
                RoundedRectangle(cornerRadius: 16).strokeBorder(.primary.opacity(0.12)).allowsHitTesting(false)
            }
        }
        .interactiveDismissDisabled(isCreating)
    }

    private func createRemote(_ host: ProjectDevice) {
        guard canCreate, let route, let remotePath else { return }
        let input = ClientProjectCreation.retrying(remoteRequest, name: submittedName, detail: detail,
            roles: remoteRoles, path: remotePath, maintenance: gitState.maintenance(for: gitSource))
        remoteRequest = input
        isCreating = true
        directoryError = nil
        creationError = nil
        Task { @MainActor in
            defer { isCreating = false }
            do {
                let target = try await RemoteProjectTarget.create(host: host, route: route, input: input)
                onCreated(try AppStateStore.shared.deviceProjects.insert(target))
                if dismissOnCreated { dismiss() }
            } catch let error as BackendError where error.code == "PROJECT_REPOSITORY_ROOT_REQUIRED" {
                directoryError = error.localizedDescription
            } catch { creationError = error.localizedDescription }
        }
    }

    private var includesDestination: Bool {
        guard let remoteHost else { return directory.includesLocal }
        return directory.includesDevice(remoteHost)
    }

    private var canCreate: Bool {
        includesDestination && !isCreating && (usesDefaultName || EntityNamePolicy.isValid(name)) && !contributorRoleIds.isEmpty
            && workspaceSupportsExecution && gitState.isReady(for: gitSource)
    }

    private func localInput() -> DesktopProjectCreation {
        let tags = tagsText.split(separator: ",")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        let input = DesktopProjectCreation(id: creationId, name: submittedName, description: detail.isEmpty ? nil : detail,
            avatarPath: avatarSourcePath, tags: tags.isEmpty ? nil : tags, workspaceId: workspaceId,
            contributorAgentIds: contributorRoleIds.sorted(), maintenance: gitState.maintenance(for: gitSource))
            .retrying(localRequest)
        localRequest = input
        return input
    }

    private func createFirstProject() {
        guard canCreate else { return }
        let input = localInput()
        isCreating = true
        creationError = nil
        Task { @MainActor in
            defer { isCreating = false }
            if let project = await client.createProject(input) {
                onCreated(project)
                if dismissOnCreated { dismiss() }
            } else {
                creationError = client.errorMessage ?? L10n("项目创建失败，可重试。")
            }
        }
    }

    private func create() -> Bool {
        guard canCreate else { return false }
        let input = localInput()
        return BackgroundTaskCenter.shared.start(
            id: input.id,
            title: L10nFormat("创建项目：%@", input.name.isEmpty ? suggestedName : input.name)
        ) {
            if let project = await client.createProject(input) {
                return .success(L10nFormat("项目“%@”已创建。", project.displayName))
            }
            return .failure(client.errorMessage ?? L10n("项目创建失败，可重试。"))
        }
    }

    private func chooseAvatar() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        panel.allowedContentTypes = AvatarImageSupport.allowedContentTypes
        if panel.runModal() == .OK {
            avatarSourcePath = panel.url?.path
        }
    }

    private var workspaceSupportsExecution: Bool {
        if remoteHost != nil { return remotePath != nil && route != nil }
        return workspaceId == nil || selectedWorkspace?.supportsProjectExecution == true
    }

    private func projectAvatar(path: String?, size: CGFloat) -> some View {
        ObjectiveAvatarView(
            objectiveID: creationId,
            name: name,
            avatarPath: path,
            size: size
        )
    }

    private func applyGeneratedFields(_ fields: [String: String]) {
        if let generatedName = fields["name"] { editedName = generatedName }
        detail = fields["description"] ?? detail
        tagsText = fields["tags"] ?? tagsText
        if !tagsText.isEmpty { showAdvanced = true }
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
