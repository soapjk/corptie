import SwiftUI
import CorptieClientCore

/// The caller owns authentication, route validation and notification preferences.
@MainActor public protocol DeviceSettingsConnection {
    var connected: Bool { get }
    func settingsAPI() async throws -> ClientManagementSettingsAPI
    func settingsFeedback() -> @MainActor (OperationNotificationEvent) -> Void
}

@MainActor public enum DeviceSettingsError {
    public static func message(_ error: Error, writing: Bool = false) -> String {
        if let failure = error as? ClientServiceFailure {
            switch failure.code {
            case "ROLE_CHANGED", "MEMORY_VERSION_CONFLICT", "MEMORY_REVIEW_CONFLICT", "PROXY_CHANGED":
                return "内容已更新，请刷新后重新操作。"
            case "AGENT_HAS_RUNNING_SESSIONS": return "此 BOT 仍有会话在运行，请先停止会话。"
            case "PROXY_INVALID": return "请使用不带账号、密码或路径的代理地址。凭据请在主机上配置。"
            case "MCP_CREDENTIALS_MANAGED_ON_HOST": return "此关联包含独立凭据，请在主机上解除。"
            case "ROLE_NOT_FOUND", "AGENT_NOT_FOUND": return "BOT 已不存在，请刷新 BOT 列表。"
            case "INVALID_INPUT", "INVALID_SETTINGS_INPUT": return "请检查名称、内容和长度后再保存。"
            default: break
            }
            switch failure.statusCode {
            case 401, 403: return "当前设备无权执行此操作，请检查配对状态。"
            case 404, 405, 501: return "此主机暂不支持这项设置，请更新主机后端。"
            case 409: return "主机状态已变化，请刷新后再操作。"
            default: break
            }
        }
        if writing { return "保存结果尚未确认，请先刷新核对，避免重复提交。" }
        switch error {
        case ClientConnectionError.httpStatus(401): return "设备授权已失效，请重新连接。"
        case ClientConnectionError.httpStatus(403): return "主机拒绝了这项请求，请检查连接。"
        case ClientConnectionError.httpStatus(404): return "此资源或接口不可用，请检查主机版本。"
        default: return "同步失败，已保留上次数据。请重试。"
        }
    }
}

/// A view owns one cancellable read, scoped to the host and currently visible page.
public struct DeviceSettingsRemote<Value: Sendable, Content: View, Fallback: View>: View {
    let connection: any DeviceSettingsConnection
    let active: Bool
    var revision = ""
    let load: @MainActor (ClientManagementSettingsAPI) async throws -> Value
    @ViewBuilder let content: (Value) -> Content
    @ViewBuilder let fallback: () -> Fallback
    @State private var value: Value?
    @State private var failure: String?
    @State private var retry = 0

    public init(connection: any DeviceSettingsConnection, active: Bool, revision: String = "",
                load: @escaping @MainActor (ClientManagementSettingsAPI) async throws -> Value,
                @ViewBuilder content: @escaping (Value) -> Content, @ViewBuilder fallback: @escaping () -> Fallback) {
        self.connection = connection
        self.active = active
        self.revision = revision
        self.load = load
        self.content = content
        self.fallback = fallback
    }

    public var body: some View {
        VStack(spacing: 0) {
            if !connection.connected {
                Label("连接中断，重新连接后可操作", systemImage: "wifi.slash")
                    .font(.footnote).foregroundStyle(.secondary).padding()
            } else if let failure {
                Text(failure).font(.callout).foregroundStyle(.secondary).padding()
                Button("刷新") { retry &+= 1 }.buttonStyle(.corptieInline)
            }
            if let value {
                content(value).disabled(!connection.connected || failure != nil)
            } else if failure != nil || !connection.connected {
                VStack(spacing: 14) { fallback() }.padding()
            } else if active { ProgressView("加载中…") }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .task(id: [String(active), String(connection.connected), revision, String(retry)]) {
            guard active, connection.connected else { return }
            failure = nil
            do {
                let result = try await load(connection.settingsAPI())
                try Task.checkCancellation()
                value = result
            } catch {
                guard !Task.isCancelled else { return }
                if let service = error as? ClientServiceFailure, [401, 403, 404].contains(service.statusCode) { value = nil }
                failure = DeviceSettingsError.message(error)
            }
        }
    }
}

public struct DeviceMCPSettings: View {
    @Environment(\.conversationStrings) private var strings
    let connection: any DeviceSettingsConnection
    let active: Bool
    var role: ClientRoleSettings?
    var changed: (() -> Void)?
    @State private var current: Set<String>?
    @State private var updating = false
    @State private var failure: String?
    @State private var refresh = 0
    @State private var target: ClientMCPSetting?

    public init(connection: any DeviceSettingsConnection, active: Bool,
                role: ClientRoleSettings? = nil, changed: (() -> Void)? = nil) {
        self.connection = connection
        self.active = active
        self.role = role
        self.changed = changed
    }

    public var body: some View {
        DeviceSettingsRemote(connection: connection, active: active, revision: String(refresh),
                          load: { try await $0.mcpServers() }) { servers in
            List {
                if let failure { Text(failure).foregroundStyle(.red) }
                Section {
                    if servers.isEmpty { Text("未安装 MCP").foregroundStyle(.secondary) }
                    ForEach(servers) { item in
                        Toggle(isOn: Binding(get: { enabled(item) }, set: { _ in target = item })) {
                            Text(item.name)
                            if role != nil && !item.enabled { Text("主机已停用").font(.caption) }
                        }
                    }
                } footer: {
                    Text(role == nil ? "此处更改主机的启用状态。安装和凭据管理请在主机上操作。"
                         : "此处仅保存 BOT 关联。会话的工具权限仍由会话单独控制。")
                }
            }
            .disabled(updating)
        } fallback: { EmptyView() }
        .navigationTitle(role == nil ? strings("管理 MCP") : strings("关联的 MCP"))
        .confirmationDialog("确认更改 MCP 设置？", isPresented: Binding(get: { target != nil }, set: {
            if !$0 { target = nil }
        }), titleVisibility: .visible, presenting: target) { item in
            Button("\(enabled(item) ? (role == nil ? strings("停用") : strings("解除关联")) : (role == nil ? strings("启用") : strings("关联"))) \(item.name)") {
                update(item)
            }
            Button("取消", role: .cancel) {}
        }
    }

    private func enabled(_ item: ClientMCPSetting) -> Bool {
        guard let role else { return item.enabled }
        return current?.contains(item.id) ?? role.mcpIds.contains(item.id)
    }

    private func update(_ item: ClientMCPSetting) {
        guard !updating else { return }
        let newValue = !enabled(item)
        updating = true
        failure = nil
        Task {
            defer { updating = false }
            do {
                try await connection.settingsAPI().setMCP(item.id, enabled: newValue, roleID: role?.id)
                if let role {
                    var ids = current ?? Set(role.mcpIds)
                    if newValue { ids.insert(item.id) } else { ids.remove(item.id) }
                    current = ids
                    changed?()
                } else { refresh &+= 1 }
            } catch { failure = DeviceSettingsError.message(error, writing: true) }
        }
    }
}

public struct DeviceConnectionSettings: View {
    @Environment(\.conversationStrings) private var strings
    let connection: any DeviceSettingsConnection
    let showsProxy: Bool
    let active: Bool
    @State private var refresh = 0
    @State private var pendingBot: ClientGatewaySettings.Bot?
    @State private var saving = false
    @State private var failure: String?

    public init(connection: any DeviceSettingsConnection, showsProxy: Bool, active: Bool) {
        self.connection = connection
        self.showsProxy = showsProxy
        self.active = active
    }

    public var body: some View {
        if showsProxy {
            DeviceSettingsRemote(connection: connection, active: active, load: { try await $0.proxies() }) { profiles in
                Form {
                    ForEach(profiles) { profile in
                        DeviceProxyEditor(connection: connection, profile: profile)
                    }
                    if !profiles.contains(where: { $0.id == "pty" }) {
                        Section("通用 PTY") { Text("当前主机未提供独立的 PTY 代理设置。").foregroundStyle(.secondary) }
                    }
                }
            } fallback: { EmptyView() }
        } else {
            DeviceSettingsRemote(connection: connection, active: active, revision: String(refresh),
                              load: { try await $0.gateway() }) { gateway in
                Form {
                    if let failure { Text(failure).foregroundStyle(.red) }
                    Section("飞书机器人") {
                        if gateway.bots.isEmpty { Text("尚未接入机器人").foregroundStyle(.secondary) }
                        ForEach(gateway.bots) { bot in
                            Toggle(isOn: Binding(get: { bot.enabled }, set: { _ in pendingBot = bot })) {
                                Text(bot.name)
                                Text(!bot.enabled ? "已停用" : bot.connected ? "已连接" : bot.running ? "运行中" : "已停止")
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                    Section {
                        LabeledContent("受信任的工作目录", value: "\(gateway.trustedWorkspaceCount) 个")
                    } footer: {
                        Text("添加机器人、配置密钥及管理目录信任范围请在主机上完成。")
                    }
                }
                .disabled(saving)
                .refreshable { refresh &+= 1 }
                .confirmationDialog("更改主机上的网关状态？", isPresented: Binding(
                    get: { pendingBot != nil }, set: { if !$0 { pendingBot = nil } }),
                    titleVisibility: .visible, presenting: pendingBot) { bot in
                    Button("\(bot.enabled ? strings("停用") : strings("启用")) \(bot.name)") { update(bot) }
                    Button("取消", role: .cancel) {}
                }
            } fallback: { EmptyView() }
        }
    }

    private func update(_ bot: ClientGatewaySettings.Bot) {
        guard !saving else { return }
        saving = true
        failure = nil
        let complete = connection.settingsFeedback()
        Task {
            defer { saving = false }
            do {
                _ = try await connection.settingsAPI().setBot(bot.id, enabled: !bot.enabled)
                refresh &+= 1
                complete(.init(category: .environment, outcome: .succeeded,
                    name: "更改网关状态", summary: bot.name))
            } catch {
                let message = DeviceSettingsError.message(error, writing: true)
                failure = message
                complete(.init(category: .environment, outcome: .errorOutcome(error),
                    name: "更改网关状态", summary: message))
            }
        }
    }
}

private struct DeviceProxyEditor: View {
    @Environment(\.conversationStrings) private var strings
    let connection: any DeviceSettingsConnection
    let profile: ClientProxyProfile
    @State private var saved: ClientProxyProfile
    @State private var draft: ClientProxyProfile
    @State private var saving = false
    @State private var failure: String?

    init(connection: any DeviceSettingsConnection, profile: ClientProxyProfile) {
        self.connection = connection
        self.profile = profile
        _saved = State(initialValue: profile)
        _draft = State(initialValue: profile)
    }

    var body: some View {
        Section {
            Toggle("启用代理", isOn: $draft.enabled)
            field("HTTP", $draft.httpProxy)
            field("HTTPS", $draft.httpsProxy)
            field("所有协议", $draft.allProxy)
            field("绕过代理", $draft.noProxy)
            if let failure { Text(failure).foregroundStyle(.red) }
            HStack {
                Button("还原") { draft = saved; failure = nil }.buttonStyle(.corptieInline)
                Spacer()
                Button(saving ? strings("保存中") : strings("保存代理设置")) { save() }.buttonStyle(.corptieAction)
            }
            .disabled(saved == draft)
        } header: {
            Text(profile.id == "codex" ? "Codex CLI" : profile.id == "choiceParser" ? "Choice Parser" : "通用 PTY")
        } footer: {
            Text("保存后用于主机新启动的进程。含凭据的地址只在主机上管理。")
        }
        .disabled(saving)
        .onChange(of: profile) { _, next in
            if saved == draft { draft = next }
            saved = next
        }
    }

    private func field(_ name: String, _ binding: Binding<String?>) -> some View {
        LabeledContent(name) {
            if let value = Binding(binding) {
                TextField("未设置", text: value, axis: .vertical)
                    #if os(iOS)
                    .keyboardType(.URL).textInputAutocapitalization(.never)
                    #endif
                    .autocorrectionDisabled().multilineTextAlignment(.trailing)
            } else {
                Text("由主机管理").foregroundStyle(.secondary)
            }
        }
    }

    private func save() {
        guard !saving else { return }
        saving = true
        failure = nil
        Task {
            defer { saving = false }
            do {
                let result = try await connection.settingsAPI().saveProxy(draft)
                saved = result
                draft = result
            } catch { failure = DeviceSettingsError.message(error, writing: true) }
        }
    }
}

/// Both lists load one bounded page. A changed host, filter or revision retires the old cursor.
public struct DeviceSettingsPages<Item: Identifiable & Sendable, Row: View>: View where Item.ID == String {
    let connection: any DeviceSettingsConnection
    let active: Bool
    let empty: String
    let page: @MainActor (String?) async throws -> ([Item], String?)
    @ViewBuilder let row: (Item) -> Row
    @State private var items: [Item] = []
    @State private var next: String?
    @State private var loading = false
    @State private var error: String?
    @State private var generation = 0

    public init(connection: any DeviceSettingsConnection, active: Bool, empty: String,
                page: @escaping @MainActor (String?) async throws -> ([Item], String?),
                @ViewBuilder row: @escaping (Item) -> Row) {
        self.connection = connection
        self.active = active
        self.empty = empty
        self.page = page
        self.row = row
    }

    public var body: some View {
        List {
            if !connection.connected { Text("连接中断，保留上次内容").foregroundStyle(.secondary) }
            ForEach(items) { item in row(item).disabled(!connection.connected) }
            if let error {
                Text(error).foregroundStyle(.secondary)
                Button("重试") { Task { await fetch(next) } }.corptieFormRow().disabled(!connection.connected)
            } else if loading {
                ProgressView().frame(maxWidth: .infinity)
            } else if next != nil {
                Button("加载更多") { Task { await fetch(next) } }.corptieFormRow().disabled(!connection.connected)
            } else if items.isEmpty && connection.connected { Text(empty).foregroundStyle(.secondary) }
        }
        .refreshable { await fetch(nil) }
        .task(id: active && connection.connected) {
            guard active, connection.connected else { return }
            await fetch(nil)
        }
        .onDisappear { generation &+= 1 }
        .onChange(of: active) { _, visible in if !visible { generation &+= 1 } }
    }

    private func fetch(_ cursor: String?) async {
        guard connection.connected, active else { return }
        generation &+= 1
        let request = generation
        loading = true
        error = nil
        defer { if generation == request { loading = false } }
        do {
            let (batch, tail) = try await page(cursor)
            guard !Task.isCancelled, request == generation else { return }
            if let tail, tail == cursor || batch.isEmpty { throw ClientConnectionError.invalidResponse }
            let previous = cursor == nil ? [] : items
            let updated = Dictionary(batch.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
            var ids = Set(previous.map(\.id))
            items = previous.map { updated[$0.id] ?? $0 } + batch.filter { ids.insert($0.id).inserted }
            next = tail
        } catch {
            if request == generation && !Task.isCancelled { self.error = DeviceSettingsError.message(error) }
        }
    }
}

public struct DeviceMemorySettings: View {
    private enum SectionID: String, CaseIterable {
        case library = "记忆库", review = "待审核", queue = "提取队列"
    }
    let connection: any DeviceSettingsConnection
    let active: Bool
    var roleID: String?
    @State private var section = SectionID.library
    @State private var search = ""
    @State private var filter = ""
    @State private var revision = 0

    public init(connection: any DeviceSettingsConnection, active: Bool, roleID: String? = nil) {
        self.connection = connection
        self.active = active
        self.roleID = roleID
    }

    public var body: some View {
        VStack(spacing: 0) {
            Picker("记忆", selection: $section) {
                ForEach(SectionID.allCases.filter { roleID == nil || $0 != .queue }, id: \.self) { item in
                    Text(item.rawValue).tag(item)
                }
            }
            .pickerStyle(.segmented).padding(.horizontal).padding(.vertical, 8)
            if section == .queue {
                DeviceSettingsRemote(connection: connection, active: active, revision: String(revision),
                                  load: { try await $0.jobs() }) { jobs in
                    List {
                        if jobs.isEmpty { Text("暂无提取任务").foregroundStyle(.secondary) }
                        ForEach(jobs) { job in
                            VStack(alignment: .leading, spacing: 5) {
                                Text(jobStatus(job.status))
                                Text(job.id).font(.caption).lineLimit(1).truncationMode(.middle)
                                Text(ConversationTimestampText.date(from: job.updatedAt)?.formatted(date: .abbreviated, time: .standard) ?? job.updatedAt).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                    .refreshable { revision &+= 1 }
                } fallback: { EmptyView() }
            } else {
                HStack {
                    Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                    TextField("搜索记忆", text: $search)
                        #if os(iOS)
                        .submitLabel(.search)
                        #endif
                        .onSubmit { filter = search.trimmingCharacters(in: .whitespacesAndNewlines) }
                        .onChange(of: search) { _, value in if value.isEmpty { filter = "" } }
                    if !search.isEmpty {
                        Button("清除") { search = "" }.buttonStyle(.corptieInline)
                    }
                }.padding(.horizontal).frame(minHeight: 44)
                DeviceSettingsPages(connection: connection, active: active,
                                 empty: section == .review ? "暂无待审核记忆" : "暂无匹配的记忆") { cursor in
                    let page = try await connection.settingsAPI().memories(roleID: roleID, review: section == .review,
                                                                          query: filter, cursor: cursor)
                    return (page.items, page.nextCursor)
                } row: { memory in
                    NavigationLink {
                        DeviceMemoryEditor(connection: connection, item: memory) { revision &+= 1 }
                    } label: {
                        VStack(alignment: .leading, spacing: 5) {
                            Text(memory.content).lineLimit(3)
                            Text(scopeLabel(memory.ownerType)).font(.caption).foregroundStyle(.secondary)
                        }
                    }.buttonStyle(.corptieRow)
                }
                .id([section.rawValue, filter, String(revision)])
            }
        }
    }

    private func scopeLabel(_ value: String) -> String {
        switch value {
        case "agent", "role": "BOT"
        case "project", "work": "项目"
        case "task": "任务"
        case "session": "会话"
        case "user", "global": "全局"
        default: value
        }
    }

    private func jobStatus(_ value: String) -> String {
        switch value {
        case "queued", "pending": "等待提取"
        case "running": "提取中"
        case "completed", "succeeded": "已完成"
        case "failed": "提取失败"
        case "retry", "retrying": "等待重试"
        default: value
        }
    }
}

private struct DeviceMemoryEditor: View {
    @Environment(\.conversationStrings) private var strings
    @Environment(\.dismiss) private var dismiss
    let connection: any DeviceSettingsConnection
    let item: ClientSettingsMemory
    let changed: () -> Void
    @State private var draft = ""
    @State private var saving = false
    @State private var removing = false
    @State private var error: String?

    var body: some View {
        Form {
            if !connection.connected { Text("连接中断，已保留草稿。") }
            if let error { Text(error).foregroundStyle(.red) }
            Section("记忆正文") {
                if item.reviewable { Text(item.content).textSelection(.enabled) }
                else { TextEditor(text: $draft).frame(minHeight: 150) }
            }
            Section {
                if item.reviewable {
                    Button("确认记忆") { submit(.confirm) }.corptieFormRow()
                } else {
                    Button("保存") { submit(.edit) }.corptieFormRow()
                        .disabled(draft == item.content || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
                Button(item.reviewable ? strings("拒绝") : strings("撤销记忆"), role: .destructive) { removing = true }
                    .corptieFormRow()
            }.disabled(!connection.connected)
        }
        .onAppear { draft = item.content }
        .navigationTitle(item.reviewable ? strings("审核记忆") : strings("记忆详情"))
        .disabled(saving)
        #if os(iOS)
        .navigationBarBackButtonHidden(saving)
        #endif
        .confirmationDialog(item.reviewable ? strings("拒绝这条记忆？") : strings("撤销这条记忆？"),
                            isPresented: $removing, titleVisibility: .visible) {
            Button("确认", role: .destructive) { submit(item.reviewable ? .reject : .revoke) }
            Button("取消", role: .cancel) {}
        }
    }

    private func submit(_ action: ClientManagementSettingsAPI.MemoryAction) {
        guard !saving else { return }
        saving = true
        error = nil
        Task {
            defer { saving = false }
            do {
                try await connection.settingsAPI().updateMemory(item, action: action, content: action == .edit ? draft : nil)
                dismiss()
                changed()
            } catch { self.error = DeviceSettingsError.message(error, writing: true) }
        }
    }
}

public struct DeviceRoleFields<Avatar: View>: View {
    @Environment(\.conversationStrings) private var strings
    @ViewBuilder let avatar: (String, String) -> Avatar
    @Binding var draft: ClientRoleDraft
    var role: ClientRoleSettings?

    public init(draft: Binding<ClientRoleDraft>, role: ClientRoleSettings? = nil,
                @ViewBuilder avatar: @escaping (String, String) -> Avatar) {
        _draft = draft
        self.role = role
        self.avatar = avatar
    }

    public var body: some View {
        Section("基本信息") {
            LabeledContent("名称") {
                TextField("输入 BOT 名称", text: $draft.name)
                    #if os(iOS)
                    .textInputAutocapitalization(.never)
                    #endif
                    .autocorrectionDisabled()
                    .accessibilityIdentifier("role-editor-name")
                if draft.name.isEmpty { Text("必填").font(.footnote).foregroundStyle(.secondary) }
            }
            if !draft.name.isEmpty && !EntityTitlePolicy.isValid(draft.name) {
                Text(strings(EntityTitlePolicy.guidance)).font(.footnote).foregroundStyle(.red)
            }
            LabeledContent("职责描述") {
                TextField("选填", text: $draft.description, axis: .vertical).lineLimit(1...5)
                    .accessibilityIdentifier("role-editor-description")
            }
            VStack(alignment: .leading, spacing: 12) {
                LabeledContent("头像") { Text("选填").font(.footnote).foregroundStyle(.secondary) }
                ScrollView(.horizontal) {
                    HStack(spacing: 8) {
                        ForEach(BuiltinRoleAvatarCatalog.ids, id: \.self) { id in
                            let ref = BuiltinRoleAvatarCatalog.reference(for: id)
                            let selected = (draft.avatarReference ?? role?.avatarReference) == ref
                            Button { draft.avatarReference = ref } label: {
                                avatar(id, ref)
                                    .overlay {
                                        if selected { Circle().stroke(.primary, lineWidth: 2).padding(-2) }
                                    }
                                    .overlay(alignment: .bottomTrailing) {
                                        if selected {
                                            Image(systemName: "checkmark.circle.fill")
                                                #if os(iOS)
                                                .foregroundStyle(.primary, Color(uiColor: .systemBackground))
                                                #else
                                                .foregroundStyle(.primary, Color(nsColor: .windowBackgroundColor))
                                                #endif
                                        }
                                    }
                            }
                            .buttonStyle(.corptieInline)
                            .accessibilityLabel("头像 \(id)")
                            .accessibilityIdentifier("role-avatar-" + id)
                            .accessibilityAddTraits(selected ? .isSelected : [])
                        }
                    }
                    .padding(4)
                }
                .scrollIndicators(.hidden)
            }
        }
        Section {
            TextField("描述它的工作方式和回复格式", text: $draft.systemPrompt, axis: .vertical)
                .lineLimit(5...)
                .accessibilityLabel("系统提示词")
                .accessibilityIdentifier("role-editor-prompt")
        } header: {
            HStack {
                Text("系统提示词")
                Spacer()
                Text("选填")
            }
        }
    }
}
