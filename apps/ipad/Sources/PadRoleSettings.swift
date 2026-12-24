import SwiftUI
import UIKit
import CorptieClientCore
import CorptieConversation

/// Only the built-in catalog can select a local resource. Uploaded paths stay on the Mac.
struct PadRoleAvatar: View {
    let roleID: String
    let reference: String?
    let size: CGFloat

    private static var images: [String: UIImage] = [:]

    private var avatarID: String? {
        BuiltinRoleAvatarCatalog.id(from: reference)
            ?? BuiltinRoleAvatarCatalog.id(from: BuiltinRoleAvatarCatalog.defaultReference(roleID: roleID))
    }

    var image: UIImage? {
        guard let id = avatarID, id != BuiltinRoleAvatarCatalog.corptieIconID else { return nil }
        if let cached = Self.images[id] { return cached }
        guard let url = Bundle.main.url(forResource: id, withExtension: "png", subdirectory: "BuiltinRoleAvatars"),
              let image = UIImage(contentsOfFile: url.path) else { return nil }
        Self.images[id] = image
        return image
    }

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image).renderingMode(.original).resizable().scaledToFill()
            } else if avatarID == BuiltinRoleAvatarCatalog.corptieIconID {
                CorptieBrandLogo()
            } else {
                Image(systemName: "person.crop.circle.fill").resizable().scaledToFit().foregroundStyle(.secondary)
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
        .accessibilityHidden(true)
    }
}

struct PadRoleSettings: View {
    let connection: PadConnection
    let store: PadControlStore
    let workspace: PadWorkspace
    let active: Bool
    let compact: Bool
    let onChatSubmitted: () -> Void
    @State private var query = ""
    @State private var selectedID: String?
    @State private var phoneDetail: String?
    @State private var creating: PadRoleCreationTarget?
    @State private var reload = 0

    private var roles: [ClientControlItem] { store.visibleItems(.roles) }
    private var matching: [ClientControlItem] {
        let search = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !search.isEmpty else { return roles }
        return roles.filter { $0.name.localizedCaseInsensitiveContains(search)
            || ($0.description ?? "").localizedCaseInsensitiveContains(search) }
    }

    var body: some View {
        GeometryReader { geometry in
            let split = !compact && geometry.size.width >= 620
            HStack(spacing: 0) {
                roleList(split: split)
                    .frame(width: split ? min(306, geometry.size.width * 0.4) : nil)
                if split {
                    Divider()
                    if let item = matching.first(where: { $0.id == selectedID }) ?? matching.first {
                        details(item.id)
                    } else {
                        ContentUnavailableView("选择 BOT", systemImage: "person.2")
                    }
                }
            }
            .toolbar(split ? .hidden : .visible, for: .navigationBar)
            .toolbar {
                if !split {
                    ToolbarItem(placement: .primaryAction) { createButton(short: true) }
                }
            }
        }
        .navigationDestination(item: $phoneDetail) { id in
            details(id).navigationTitle("BOT 详情").navigationBarTitleDisplayMode(.inline)
        }
        .sheet(item: $creating) { target in
            PadRoleCreationSheet(target: target) { id, _ in
                query = ""
                selectedID = id
                reload &+= 1
            }
        }
        .task(id: active && connection.connected) {
            guard active, connection.connected, store.items[.roles] == nil,
                  !store.dirty.contains(.roles) else { return }
            await store.refresh(.roles, connection: connection)
        }
    }

    private func createButton(short: Bool) -> some View {
        Button {
            creating = PadRoleCreationTarget(connection: connection, store: store, name: connection.projectTitleDevice.name,
                available: { [workspace] in !workspace.realtimeReconnectFailed })
        } label: {
            if short { Image(systemName: "plus").frame(width: 44, height: 44) }
            else { Label("新建 BOT", systemImage: "plus").font(.subheadline) }
        }
        .buttonStyle(.corptieInline)
        .disabled(!connection.canWriteWorkspace || !connection.supportsHostManagement ||
                  connection.inventoryScope == nil || workspace.realtimeReconnectFailed)
        .accessibilityLabel("新建 BOT")
        .accessibilityIdentifier("settings.roles.create")
    }

    private func roleList(split: Bool) -> some View {
        let filtered = matching
        let current = filtered.first(where: { $0.id == selectedID })?.id ?? filtered.first?.id
        return VStack(spacing: 0) {
            if split {
                HStack {
                    Text("BOT").font(.headline)
                    Text("\(roles.count)\(store.cursors[.roles] == nil ? "" : "+")")
                        .font(.caption).foregroundStyle(.secondary)
                    Spacer()
                    createButton(short: false)
                }
                .padding(.horizontal, 16).frame(height: 44)
            }
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                TextField("搜索 BOT 名称、描述或专长", text: $query)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
            }
            .font(.subheadline).padding(10)
            .background(PadNavigationColors.sidebar, in: RoundedRectangle(cornerRadius: 10))
            .padding(.horizontal, 14).padding(.vertical, 8)
            if !connection.connected {
                Text("连接中断，保留上次的 BOT 列表").font(.footnote).foregroundStyle(.secondary)
            }
            ScrollView {
                LazyVStack(spacing: 0) {
                    ForEach(filtered) { role in
                        Button {
                            selectedID = role.id
                            if !split { phoneDetail = role.id }
                        } label: {
                            HStack(spacing: 12) {
                                PadRoleAvatar(roleID: role.id, reference: role.avatarReference, size: 41)
                                VStack(alignment: .leading, spacing: 5) {
                                    Text(role.name).font(.body.weight(.medium)).lineLimit(1)
                                    if let summary = role.description, !summary.isEmpty {
                                        Text(summary).font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
                                    }
                                }
                                Spacer(minLength: 0)
                                if !split { Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary) }
                            }
                            .frame(minHeight: 72).padding(.horizontal, 15)
                            .background(split && role.id == current ? PadNavigationColors.selection : Color.clear)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.corptieContainer)
                        .accessibilityAddTraits(split && role.id == current ? .isSelected : [])
                        .accessibilityIdentifier("settings.roles.\(role.id)")
                        Divider().padding(.leading, 68)
                    }
                    if filtered.isEmpty && store.items[.roles] != nil && store.errors[.roles] == nil {
                        ContentUnavailableView(query.isEmpty ? PadL10n("暂无 BOT") : PadL10n("没有匹配的 BOT"), systemImage: "person.2")
                    }
                    PadCatalogFooter(kind: .roles, connection: connection, store: store)
                }
            }
            .refreshable { if connection.connected { await store.refresh(.roles, connection: connection) } }
            Divider()
            HStack {
                NavigationLink {
                    PadSkillCatalog(store: store, connection: connection)
                } label: { Label("技能库", systemImage: "square.stack.3d.up") }
                Spacer()
                NavigationLink {
                    PadMCPSettings(connection: connection, active: active)
                } label: { Label("管理 MCP", systemImage: "wrench.and.screwdriver") }
            }
            .buttonStyle(.corptieInline)
            .font(.subheadline).padding(.horizontal, 16).frame(minHeight: 52)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func details(_ id: String) -> some View {
        let item = roles.first { $0.id == id }
        return PadRoleDetail(connection: connection, store: store, id: id, active: active,
            revision: "\(item?.updatedAt ?? "")-\(reload)", showsHeading: phoneDetail == nil,
            onChatSubmitted: onChatSubmitted, didSave: saved, didDelete: {
                phoneDetail = nil
                selectedID = nil
                Task { await store.refresh(.roles, connection: connection) }
            })
            .id(id)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func saved(_ id: String) {
        if !roles.contains(where: { $0.id == id }) { query = "" }
        selectedID = id
        reload &+= 1
        Task { await store.refresh(.roles, connection: connection) }
    }
}

private struct PadRoleDetail: View {
    let connection: PadConnection
    let store: PadControlStore
    let id: String
    let active: Bool
    let revision: String
    let showsHeading: Bool
    let onChatSubmitted: () -> Void
    let didSave: (String) -> Void
    let didDelete: () -> Void
    @State private var starting = false
    @State private var deleting = false
    @State private var saving = false
    @State private var failure: String?

    var body: some View {
        PadSettingsRemote(connection: connection, active: active, revision: revision,
                          load: { try await $0.role(id) }) { role in
            VStack(spacing: 0) {
                HStack(spacing: 16) {
                    if showsHeading { Text("BOT 详情").font(.headline) }
                    Spacer()
                    NavigationLink {
                        PadRoleEditor(connection: connection, store: store, role: role, didSave: didSave)
                    } label: { Text("编辑") }
                    .buttonStyle(.corptieInline)
                    Menu {
                        Button("删除 BOT", systemImage: "trash", role: .destructive) { deleting = true }
                    } label: { Image(systemName: "ellipsis").frame(width: 36, height: 44) }
                        .buttonStyle(.corptieInline)
                        .accessibilityLabel("BOT 操作")
                }
                .disabled(!connection.connected || saving)
                Divider()
                ScrollView {
                    VStack(alignment: .leading, spacing: 18) {
                        if let failure { Text(failure).font(.footnote).foregroundStyle(.red) }
                        ViewThatFits(in: .horizontal) {
                            HStack(spacing: 16) {
                                identity(role).frame(minWidth: 210)
                                Spacer(minLength: 0)
                                start.fixedSize()
                            }
                            VStack(alignment: .leading, spacing: 14) { identity(role); start }
                        }
                        Divider()
                        Text("系统提示词").font(.subheadline.weight(.semibold))
                        Text(role.systemPrompt.isEmpty ? PadL10n("未设置") : role.systemPrompt)
                            .textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
                            .fixedSize(horizontal: false, vertical: true)
                        VStack(spacing: 0) {
                            Divider()
                            NavigationLink {
                                PadRoleEditor(connection: connection, store: store, role: role,
                                              skillsOnly: true, didSave: didSave)
                            } label: { link("BOT 技能", "square.stack.3d.up", role.skillIds.count) }
                            Divider()
                            NavigationLink {
                                PadMCPSettings(connection: connection, active: active, role: role) { didSave(id) }
                            } label: { link("关联的 MCP", "wrench.and.screwdriver", role.mcpIds.count) }
                            Divider()
                            NavigationLink {
                                PadMemorySettings(connection: connection, active: active, roleID: id)
                                    .navigationTitle("BOT 记忆")
                            } label: { link("BOT 记忆", "brain.head.profile", nil) }
                            Divider()
                        }
                        .buttonStyle(.corptieContainer)
                    }
                    .padding(.vertical, 20)
                }
            }
            .padding(.horizontal, 18)
            .confirmationDialog("删除 BOT「\(role.name)」？", isPresented: $deleting, titleVisibility: .visible) {
                Button("删除 BOT", role: .destructive) { remove(role) }
                Button("取消", role: .cancel) {}
            }
        } fallback: {
            // Old hosts still supply role summaries and support starting a chat.
            if let item = store.visibleItems(.roles).first(where: { $0.id == id }) {
                Text(item.name).font(.headline)
                if let summary = item.description { Text(summary).font(.callout) }
                start
            }
        }
        .sheet(isPresented: $starting) {
            PadCreateChatSheet(connection: connection, commands: connection.deviceCommands().chats, initialRoleID: id,
                               onSubmitted: onChatSubmitted)
        }
    }

    private func identity(_ role: ClientRoleSettings) -> some View {
        HStack(spacing: 14) {
            PadRoleAvatar(roleID: role.id, reference: role.avatarReference, size: 68)
            VStack(alignment: .leading, spacing: 5) {
                Text(role.name).font(.title3.bold()).textSelection(.enabled)
                if !role.description.isEmpty {
                    Text(role.description).font(.subheadline).foregroundStyle(.secondary)
                }
            }
        }
    }

    private var start: some View {
        Button { starting = true } label: {
            Label("开始新会话", systemImage: "plus.bubble")
                .font(.subheadline.weight(.medium)).foregroundStyle(.white)
                .frame(maxWidth: .infinity, minHeight: 44).padding(.horizontal, 14)
                .background(PadNavigationColors.accent, in: RoundedRectangle(cornerRadius: 12))
        }
        .buttonStyle(.corptieContainer)
        .disabled(!connection.connected || saving || connection.deviceCommands().chats.isBusy)
        .accessibilityIdentifier("settings.role.start")
    }

    private func link(_ name: String, _ symbol: String, _ count: Int?) -> some View {
        HStack {
            Label(name, systemImage: symbol)
            Spacer()
            if let count { Text(String(count)).foregroundStyle(.secondary) }
            Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary)
        }
        .frame(minHeight: 52).contentShape(Rectangle())
    }

    private func remove(_ role: ClientRoleSettings) {
        guard !saving else { return }
        saving = true
        Task {
            defer { saving = false }
            do {
                try await connection.settingsAPI().deleteRole(role)
                didDelete()
            } catch { failure = PadSettingsError.message(error, writing: true) }
        }
    }
}

struct PadRoleCreationSheet: View {
    let target: PadRoleCreationTarget
    let didCreate: (String, String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var draft = ClientRoleDraft()
    @State private var skillSearch = ""
    @State private var confirmDiscard = false
    @State private var failure: String?

    private var modified: Bool {
        !draft.name.isEmpty || !draft.description.isEmpty || !draft.systemPrompt.isEmpty ||
            draft.avatarReference != nil || !draft.skillIds.isEmpty
    }

    private var canSubmit: Bool {
        target.writable && !target.saving && !target.completed && EntityTitlePolicy.isValid(draft.name)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    LabeledContent {
                        Text(verbatim: target.name)
                    } label: {
                        Label("创建位置", systemImage: "desktopcomputer")
                    }
                    if target.showsConnectionIssue { connectionIssue }
                }
                if let failure {
                    Section { Text(failure).font(.footnote).foregroundStyle(.red) }
                }
                if target.unresolved != nil {
                    Section {
                        Text("尚未收到创建结果，请先核对，避免重复创建。").font(.footnote)
                        Button("核对创建结果", action: submit)
                            .corptieFormRow().disabled(!canSubmit)
                            .accessibilityIdentifier("role-create-reconcile")
                    }
                }
                Group {
                    PadRoleFields(draft: $draft)
                    Section {
                        NavigationLink {
                            skillPicker
                        } label: {
                            LabeledContent {
                                Text(draft.skillIds.isEmpty ? PadL10n("未选择") :
                                    String(format: PadL10n("已选 %lld 项"), Int64(draft.skillIds.count)))
                            } label: {
                                Label("BOT 技能", systemImage: "square.stack.3d.up")
                            }
                        }
                        .accessibilityIdentifier("role-create-skills")
                    } footer: {
                        Text("可稍后添加技能。工具权限由每个会话单独设置。")
                    }
                }
                .disabled(target.saving || target.unresolved != nil || target.completed)
            }
            .navigationTitle("新建 BOT")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") {
                        if modified { confirmDiscard = true } else { dismiss() }
                    }
                    .buttonStyle(.corptieInline)
                    .disabled(target.saving)
                    .accessibilityIdentifier("role-create-cancel")
                    .confirmationDialog("放弃新建 BOT？", isPresented: $confirmDiscard, titleVisibility: .visible) {
                        discardActions
                    } message: { discardMessage }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(target.saving ? PadL10n("创建中…") : PadL10n("创建"), action: submit)
                        .buttonStyle(.corptieInline)
                        .fontWeight(.semibold)
                        .disabled(!canSubmit || target.unresolved != nil)
                        .accessibilityIdentifier("role-create-submit")
                }
            }
        }
        .presentationDragIndicator(.visible)
        .interactiveDismissDisabled(target.saving)
        .dismissalConfirmationDialog("放弃新建 BOT？", shouldPresent: modified && !target.saving) {
            discardActions
        } message: { discardMessage }
    }

    @ViewBuilder private var discardActions: some View {
        Button("放弃草稿", role: .destructive) { dismiss() }
        Button("继续编辑", role: .cancel) {}
    }

    private var discardMessage: Text {
        target.unresolved == nil ? Text("已填写的内容将丢失。") : Text("创建结果尚未确认。关闭页面不会撤销已提交的请求。")
    }

    @ViewBuilder private var connectionIssue: some View {
        let connection = target.connection
        if connection.connected && !target.matchesConnection {
            Text("创建目标已变化，请重新选择设备。").font(.footnote).foregroundStyle(.secondary)
        } else {
            Text("连接中断，已保留草稿。").font(.footnote).foregroundStyle(.secondary)
            Button("重试连接") {
                if connection.connected { connection.retryRealtimeRecovery() }
                else { Task { await connection.connectIfNeeded() } }
            }
            .corptieFormRow()
        }
    }

    @ViewBuilder private var skillPicker: some View {
        if target.matchesConnection {
            List {
                Section {
                    PadSkillCatalog(store: target.store, connection: target.connection, selection: $draft.skillIds,
                                    filter: skillSearch)
                } header: {
                    HStack {
                        Text(verbatim: target.name)
                        Spacer()
                        Text(String(format: PadL10n("已选 %lld 项"), Int64(draft.skillIds.count)))
                    }
                }
            }
            .searchable(text: $skillSearch, prompt: PadL10n("搜索技能"))
            .navigationTitle("BOT 技能")
            .navigationBarTitleDisplayMode(.inline)
        } else {
            Text("连接中断，已保留草稿。")
        }
    }

    private func submit() {
        guard canSubmit else { return }
        failure = nil
        let submitted = draft
        Task {
            guard !target.saving, !target.completed else { return }
            do {
                let id = try await target.create(submitted)
                didCreate(id, submitted.name)
                dismiss()
            } catch {
                if target.completed { failure = PadL10n("BOT 已创建，请在原设备上查看。") }
                else if target.unresolved == nil { failure = PadL10n(PadSettingsError.message(error, writing: true)) }
            }
        }
    }
}

private struct PadRoleFields: View {
    @Binding var draft: ClientRoleDraft
    var role: ClientRoleSettings?

    var body: some View {
        Section("基本信息") {
            LabeledContent("名称") {
                TextField("输入 BOT 名称", text: $draft.name)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .accessibilityIdentifier("role-editor-name")
                if draft.name.isEmpty { Text("必填").font(.footnote).foregroundStyle(.secondary) }
            }
            if !draft.name.isEmpty && !EntityTitlePolicy.isValid(draft.name) {
                Text(PadL10n(EntityTitlePolicy.guidance)).font(.footnote).foregroundStyle(.red)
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
                                PadRoleAvatar(roleID: id, reference: ref, size: 44)
                                    .overlay {
                                        if selected { Circle().stroke(.primary, lineWidth: 2).padding(-2) }
                                    }
                                    .overlay(alignment: .bottomTrailing) {
                                        if selected {
                                            Image(systemName: "checkmark.circle.fill")
                                                .foregroundStyle(.primary, Color(uiColor: .systemBackground))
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

private struct PadRoleEditor: View {
    @Environment(\.dismiss) private var dismiss
    let connection: PadConnection
    let store: PadControlStore
    let role: ClientRoleSettings
    let skillsOnly: Bool
    let didSave: (String) -> Void
    @State private var draft: ClientRoleDraft
    @State private var saving = false
    @State private var failure: String?

    init(connection: PadConnection, store: PadControlStore, role: ClientRoleSettings,
         skillsOnly: Bool = false, didSave: @escaping (String) -> Void) {
        self.connection = connection
        self.store = store
        self.role = role
        self.skillsOnly = skillsOnly
        self.didSave = didSave
        _draft = State(initialValue: ClientRoleDraft(role))
    }

    var body: some View {
        Form {
            if let failure { Text(failure).foregroundStyle(.red) }
            if !connection.connected { Text("连接中断，已保留草稿。").foregroundStyle(.secondary) }
            if !skillsOnly { PadRoleFields(draft: $draft, role: role) }
            Section("BOT 技能") {
                PadSkillCatalog(store: store, connection: connection, selection: $draft.skillIds)
            }
        }
        .disabled(saving)
        .navigationTitle(skillsOnly ? PadL10n("BOT 技能") : PadL10n("编辑 BOT"))
        .navigationBarTitleDisplayMode(.inline)
        .navigationBarBackButtonHidden(saving)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                Button(saving ? PadL10n("保存中") : PadL10n("保存")) { save() }
                    .buttonStyle(.corptieInline)
                    .disabled(saving || !connection.connected || !EntityTitlePolicy.isValid(draft.name))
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
                let id = try await connection.settingsAPI().saveRole(draft, id: role.id)
                didSave(id)
                dismiss()
            } catch { failure = PadSettingsError.message(error, writing: true) }
        }
    }
}

private struct PadSkillCatalog: View {
    let store: PadControlStore
    let connection: PadConnection
    var selection: Binding<[String]>?
    var filter = ""
    @State private var query = ""

    var body: some View {
        Group {
            if selection == nil {
                List { rows }.navigationTitle("技能库").searchable(text: $query, prompt: PadL10n("搜索技能"))
            } else { rows }
        }
        .task(id: connection.connected) {
            if connection.connected && (store.items[.skills] == nil || store.dirty.contains(.skills)) {
                await store.refresh(.skills, connection: connection)
            }
        }
    }

    @ViewBuilder private var rows: some View {
        let query = (selection == nil ? self.query : filter).trimmingCharacters(in: .whitespacesAndNewlines)
        let skills = store.visibleItems(.skills).filter {
            query.isEmpty || $0.name.localizedCaseInsensitiveContains(query)
        }
        if skills.isEmpty && store.items[.skills] != nil { Text("暂无匹配的技能").foregroundStyle(.secondary) }
        ForEach(skills) { skill in
            if let selection {
                Toggle(skill.name, isOn: Binding(get: { selection.wrappedValue.contains(skill.id) }, set: { enabled in
                    selection.wrappedValue.removeAll { $0 == skill.id }
                    if enabled { selection.wrappedValue.append(skill.id) }
                }))
            } else {
                VStack(alignment: .leading, spacing: 6) {
                    Text(skill.name).font(.headline)
                    if let description = skill.description { Text(description).foregroundStyle(.secondary) }
                }
            }
        }
        PadCatalogFooter(kind: .skills, connection: connection, store: store)
    }
}

private struct PadCatalogFooter: View {
    let kind: ClientControlKind
    let connection: PadConnection
    let store: PadControlStore

    var body: some View {
        if store.loading.contains(kind) {
            ProgressView().padding()
        } else if let error = store.errors[kind] {
            Text(error).font(.footnote).foregroundStyle(.secondary)
            Button("重试") { Task { await store.refresh(kind, connection: connection) } }
                .buttonStyle(.corptieRow).disabled(!connection.connected)
        } else if store.cursors[kind] != nil {
            Button("加载更多") { Task { await store.refresh(kind, connection: connection, more: true) } }
                .buttonStyle(.corptieRow).disabled(!connection.connected)
        }
    }
}
