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
    let active: Bool
    let compact: Bool
    let onChatSubmitted: () -> Void
    @State private var query = ""
    @State private var selectedID: String?
    @State private var phoneDetail: String?
    @State private var creating = false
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
        .navigationDestination(isPresented: $creating) {
            PadRoleEditor(connection: connection, store: store, role: nil, didSave: saved)
        }
        .task(id: active && connection.connected) {
            guard active, connection.connected, store.items[.roles] == nil,
                  !store.dirty.contains(.roles) else { return }
            await store.refresh(.roles, connection: connection)
        }
    }

    private func createButton(short: Bool) -> some View {
        Button { creating = true } label: {
            if short { Image(systemName: "plus").frame(width: 44, height: 44) }
            else { Label("新建 BOT", systemImage: "plus").font(.subheadline) }
        }
        .buttonStyle(.corptieInline)
        .disabled(!connection.connected)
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

private struct PadRoleEditor: View {
    @Environment(\.dismiss) private var dismiss
    let connection: PadConnection
    let store: PadControlStore
    let role: ClientRoleSettings?
    let skillsOnly: Bool
    let didSave: (String) -> Void
    @State private var draft: ClientRoleDraft
    @State private var saving = false
    @State private var failure: String?

    init(connection: PadConnection, store: PadControlStore, role: ClientRoleSettings?,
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
            if !skillsOnly {
                Section("BOT 信息") {
                    TextField("名称", text: $draft.name)
                        .accessibilityIdentifier("role-editor-name")
                    if !draft.name.isEmpty && !EntityTitlePolicy.isValid(draft.name) {
                        Text(EntityTitlePolicy.guidance).font(.caption).foregroundStyle(.secondary)
                    }
                    TextField("描述", text: $draft.description, axis: .vertical).lineLimit(2...5)
                    ScrollView(.horizontal) {
                        HStack(spacing: 8) {
                            ForEach(BuiltinRoleAvatarCatalog.ids, id: \.self) { id in
                                let ref = BuiltinRoleAvatarCatalog.reference(for: id)
                                let selected = (draft.avatarReference ?? role?.avatarReference) == ref
                                Button {
                                    draft.avatarReference = ref
                                } label: {
                                    PadRoleAvatar(roleID: id, reference: ref, size: 44)
                                        .overlay(alignment: .bottomTrailing) {
                                            if selected { Image(systemName: "checkmark.circle.fill").foregroundStyle(.indigo) }
                                        }
                                }
                                .buttonStyle(.corptieInline)
                                .accessibilityLabel("头像 \(id)")
                                .accessibilityAddTraits(selected ? .isSelected : [])
                            }
                        }
                    }
                }
                Section("系统提示词") {
                    TextEditor(text: $draft.systemPrompt).frame(minHeight: 124)
                        .accessibilityLabel("系统提示词")
                }
            }
            Section("BOT 技能") {
                PadSkillCatalog(store: store, connection: connection, selection: $draft.skillIds)
            }
        }
        .disabled(saving)
        .navigationTitle(skillsOnly ? PadL10n("BOT 技能") : role == nil ? PadL10n("新建 BOT") : PadL10n("编辑 BOT"))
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
                let id = try await connection.settingsAPI().saveRole(draft, id: role?.id)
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
    @State private var query = ""

    var body: some View {
        Group {
            if selection == nil {
                List { rows }.navigationTitle("技能库").searchable(text: $query, prompt: PadL10n("搜索技能"))
            } else { rows }
        }
        .task(id: connection.connected) {
            if connection.connected && store.items[.skills] == nil && !store.dirty.contains(.skills) {
                await store.refresh(.skills, connection: connection)
            }
        }
    }

    @ViewBuilder private var rows: some View {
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
