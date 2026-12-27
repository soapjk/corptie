import SwiftUI
import CorptieClientCore

extension SessionCreationScene {
    var phoneTitle: String {
        switch self {
        case .chat: "聊天"
        case .task: "普通任务"
        case .childTask: "子任务"
        case .shadow: "影子任务"
        case .projectChat: "项目讨论"
        case .temporaryProcessing: "临时处理"
        }
    }

    var phoneFallback: String { self == .shadow ? fallbackTitle : "默认引擎" }
}

extension TaskCreationSettings {
    func allowsPermission(_ scene: SessionCreationScene, selection: SessionModelSelection) -> Bool {
        let id = selection.providerId ?? defaultProviderId
        return scene != .shadow && providers.contains { $0.id == id && $0.supportsPermissions }
    }
}

/// An unconfirmed sheet owns only one scene. Build the payload from its original
/// revision, so changing the ordinary task still pins the other scenes' models.
struct CreationSceneEdit: Identifiable {
    let id: SessionCreationScene
    let original: CreationSettingsDraft
    var selection: SessionModelSelection
    var inheritsPermission: Bool
    var choice: ComposerPermissionChoice?

    init(_ scene: SessionCreationScene, draft: CreationSettingsDraft) {
        id = scene
        original = draft
        selection = draft.value[scene]
        let custom = draft.permissionOverrides[scene.rawValue]
        inheritsPermission = custom == nil
        // A custom Mac approval policy is valid for the device, but not a scene preset.
        choice = custom ?? ComposerPermissionChoice.choices.first { $0 == draft.permissions }
    }

    func proposal(in settings: TaskCreationSettings) -> CreationSettingsDraft? {
        guard !settings.readOnly else { return nil }
        var result = original
        result.value[id] = selection
        if id != .shadow {
            if inheritsPermission {
                result.permissionOverrides[id.rawValue] = nil
            } else {
                guard let choice, ComposerPermissionChoice.choices.contains(choice),
                      settings.allowsPermission(id, selection: selection) else { return nil }
                result.permissionOverrides[id.rawValue] = choice
            }
        }
        return result == original ? nil : result
    }
}

private extension View {
    func defaultsGroup() -> some View {
        let shape = RoundedRectangle(cornerRadius: 19, style: .continuous)
        #if os(iOS)
        let fill = Color(uiColor: .secondarySystemGroupedBackground)
        #else
        let fill = Color(nsColor: .controlBackgroundColor)
        #endif
        return background(fill, in: shape).clipShape(shape)
    }
}

/// Only the text reflows. The disclosure button, menu and their presentations
/// stay mounted as the available width and preferred text size change.
private struct DefaultsRow<Value: View>: View {
    let title: String
    var menu = false
    @ViewBuilder let value: Value

    var body: some View {
        HStack(spacing: 11) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 12) {
                    Text(title)
                    Spacer(minLength: 0)
                    value
                }
                VStack(alignment: .leading, spacing: 4) {
                    Text(title)
                    value
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .multilineTextAlignment(.leading)
            }
            Image(systemName: menu ? "chevron.up.chevron.down" : "chevron.right")
                .font(.footnote.weight(.semibold)).foregroundStyle(menu ? .secondary : .tertiary)
                .accessibilityHidden(true)
        }
        .font(.body)
        .padding(.horizontal, 17).padding(.vertical, 10)
        .frame(maxWidth: .infinity, minHeight: 59)
        .contentShape(Rectangle())
    }
}

struct PhoneDefaultsModelRow: View {
    @Environment(\.conversationStrings) private var strings
    let title: String
    let scene: SessionCreationScene
    let selection: SessionModelSelection
    let settings: TaskCreationSettings

    var body: some View {
        DefaultsRow(title: title) {
            if selection.providerId == nil {
                Text(strings(scene.phoneFallback)).font(.callout).foregroundStyle(.secondary)
            } else {
                HStack(spacing: 6) {
                    if ComposerServiceTier.isFast(selection.serviceTier) {
                        Image(systemName: "bolt.fill").font(.caption).accessibilityLabel(strings("Fast"))
                    }
                    Text(verbatim: settings.title(for: selection, scene: scene))
                        .font(.callout.weight(.medium)).lineLimit(2).truncationMode(.middle)
                    if let level = selection.reasoningLevel, !level.isEmpty {
                        Text(ComposerModelLabel.reasoningShort(level))
                            .font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                            .lineLimit(1).padding(.horizontal, 6).padding(.vertical, 2)
                            .background(.primary.opacity(0.075), in: RoundedRectangle(cornerRadius: 5))
                            .layoutPriority(1)
                            .accessibilityLabel(strings(ComposerModelLabel.reasoningTitle(level)))
                    }
                }
            }
        }
    }
}

struct PhoneCreationSettings<Selector: View, Status: View>: View {
    @Environment(\.conversationStrings) private var strings
    @Environment(\.isEnabled) private var enabled
    let state: ProviderCommonSettings
    let selector: (SessionCreationScene, Binding<SessionModelSelection>, TaskCreationSettings) -> Selector
    @ViewBuilder let status: () -> Status
    @State private var editor: CreationSceneEdit?

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(strings("新会话默认设置")).font(.title3.weight(.semibold))
                .padding(.leading, 5).accessibilityAddTraits(.isHeader)
            if let settings = state.catalog, let draft = state.creation {
                let locked = state.readOnly(.creation) || state.busy(.creation)
                Menu {
                    ComposerPermissionOptions(selection: draft.permissions) { state.creation?.permissions = $0 }
                } label: {
                    DefaultsRow(title: strings("设备默认权限"), menu: true) {
                        Label(draft.permissions.displayName(strings), systemImage: "shield").font(.callout)
                    }
                }
                .corptieIconMenuStyle().menuIndicator(.hidden)
                .defaultsGroup().disabled(locked)
                .accessibilityIdentifier("settings.defaults.device")
                status()
                // A scene save must never silently commit a pending device-level change.
                scenes(draft, settings).disabled(locked || state.changed(.creation))
                    .padding(.top, 16)
            } else {
                status()
                if !state.busy(.creation), state.notices[.creation] != nil {
                    Button(strings("重试")) { Task { await state.load(.creation) } }
                        .buttonStyle(.corptieAction)
                }
            }
        }
        .padding(.vertical, 8)
        .sheet(item: $editor) { item in
            if let settings = state.catalog {
                PhoneSceneEditor(edit: item, settings: settings, state: state, enabled: enabled, selector: selector)
            }
        }
    }

    private func scenes(_ draft: CreationSettingsDraft, _ settings: TaskCreationSettings) -> some View {
        VStack(alignment: .leading, spacing: 11) {
            HStack {
                Text(strings("会话类型"))
                Spacer()
                Text(strings("默认模型"))
            }
            .font(.footnote.weight(.medium)).foregroundStyle(.secondary)
            .padding(.leading, 17).padding(.trailing, 38)
            .accessibilityAddTraits(.isHeader)

            VStack(spacing: 0) {
                ForEach(SessionCreationScene.allCases, id: \.self) { scene in
                    if scene != SessionCreationScene.allCases.first { Divider().padding(.horizontal, 17) }
                    Button { editor = CreationSceneEdit(scene, draft: draft) } label: {
                        VStack(alignment: .leading, spacing: 0) {
                            PhoneDefaultsModelRow(title: strings(scene.phoneTitle), scene: scene,
                                                  selection: draft.value[scene], settings: settings)
                            if scene != .shadow {
                                if !settings.allowsPermission(scene, selection: draft.value[scene]) {
                                    permissionNote(strings("引擎不支持权限设置"))
                                } else if let choice = draft.permissionOverrides[scene.rawValue] {
                                    permissionNote(choice.displayName(strings))
                                }
                            }
                        }
                    }
                    .buttonStyle(.corptieActionRow)
                    .accessibilityHint(strings("设置模型与权限"))
                    .accessibilityIdentifier("settings.defaults.\(scene.rawValue)")
                }
            }
            .defaultsGroup()

            Text(strings("影子任务的权限跟随主会话，其余类型可单独设置。"))
                .font(.footnote).foregroundStyle(.secondary)
                .padding(.horizontal, 8).fixedSize(horizontal: false, vertical: true)
        }
    }

    private func permissionNote(_ text: String) -> some View {
        Label(text, systemImage: "shield").font(.footnote).foregroundStyle(.secondary)
            .padding(.horizontal, 17).padding(.bottom, 10)
    }
}

struct PhoneSceneEditor<Selector: View>: View {
    @Environment(\.conversationStrings) private var strings
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.colorScheme) private var scheme
    @State private var edit: CreationSceneEdit
    @State private var failed = false
    let settings: TaskCreationSettings
    let state: ProviderCommonSettings
    let enabled: Bool
    let selector: (SessionCreationScene, Binding<SessionModelSelection>, TaskCreationSettings) -> Selector

    init(edit: CreationSceneEdit, settings: TaskCreationSettings, state: ProviderCommonSettings, enabled: Bool,
         selector: @escaping (SessionCreationScene, Binding<SessionModelSelection>, TaskCreationSettings) -> Selector) {
        _edit = State(initialValue: edit)
        self.settings = settings
        self.state = state
        self.enabled = enabled
        self.selector = selector
    }

    var body: some View {
        let busy = state.busy(.creation)
        let stale = state.creation != edit.original
        let editable = enabled && !busy && !stale && !settings.readOnly
        VStack(spacing: 0) {
            header.disabled(busy)
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    selector(edit.id, $edit.selection, settings)
                        .defaultsGroup()
                        .accessibilityIdentifier("settings.defaults.model")
                    permissions
                }
                .disabled(!editable)
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
            .scrollBounceBehavior(.basedOnSize)
            VStack(alignment: .leading, spacing: 12) {
                if stale {
                    Text(strings("配置已变化，请关闭后重新打开。"))
                } else if failed, let notice = state.notices[.creation] {
                    Text(strings(notice))
                    Button(strings("放弃并重新读取")) {
                        Task {
                            await state.load(.creation, discarding: true)
                            if state.notices[.creation] == nil { dismiss() }
                        }
                    }
                    .buttonStyle(.corptieActionRow).disabled(!editable)
                } else if !enabled && !busy {
                    Text(strings("离线期间仅可查看，重新连接后可编辑。"))
                } else {
                    Text(strings.format("仅对新建的%@生效。", strings(edit.id.title)))
                }
                saveButton(editable ? edit.proposal(in: settings) : nil)
            }
            .font(.footnote).foregroundStyle(.secondary)
            .padding(.horizontal, 20).padding(.bottom, 10)
        }
        .interactiveDismissDisabled(busy)
        #if os(iOS)
        .presentationBackground(Color(uiColor: .systemGroupedBackground))
        .presentationDragIndicator(.visible)
        .presentationDetents(typeSize.isAccessibilitySize || failed ? [.large] : [.height(410), .large])
        #endif
    }

    private var header: some View {
        Text(strings(edit.id.title)).font(.headline).multilineTextAlignment(.center)
            .accessibilityAddTraits(.isHeader)
            .padding(.horizontal, 60)
            .frame(maxWidth: .infinity, minHeight: 54)
            .overlay(alignment: .trailing) {
                Button { dismiss() } label: {
                    Image(systemName: "xmark").font(.body.weight(.semibold))
                        .frame(width: 38, height: 38)
                        .background(.primary.opacity(0.07), in: Circle())
                        .frame(width: 44, height: 44).contentShape(Circle())
                }
                .buttonStyle(.corptieCircle).keyboardShortcut(.cancelAction)
                .accessibilityLabel(strings("关闭"))
                .accessibilityIdentifier("settings.defaults.close")
                .padding(.trailing, 16)
            }
            .padding(.top, 16)
    }

    @ViewBuilder private var permissions: some View {
        if edit.id == .shadow {
            Label(strings("权限跟随主会话"), systemImage: "lock").foregroundStyle(.secondary)
        } else if !settings.allowsPermission(edit.id, selection: edit.selection) {
            Text(strings("引擎不支持权限设置")).foregroundStyle(.secondary)
            if !edit.inheritsPermission {
                Button(strings("恢复默认")) { edit.inheritsPermission = true }
                    .buttonStyle(.corptieActionRow)
            }
        } else {
            VStack(spacing: 13) {
                Toggle(isOn: $edit.inheritsPermission) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(strings("使用设备默认权限"))
                        Text(strings.format("设备默认值为“%@”", edit.original.permissions.displayName(strings)))
                            .font(.footnote).foregroundStyle(.secondary)
                    }
                }
                .tint(.primary)
                .accessibilityIdentifier("settings.defaults.inherit")
                if !edit.inheritsPermission {
                    Divider()
                    permissionChoices
                }
            }
            .padding(16).defaultsGroup()
        }
    }

    @ViewBuilder private var permissionChoices: some View {
        let choices = ComposerPermissionChoice.choices
        if typeSize > .xLarge {
            ForEach(choices, id: \.sandbox) { choice in
                Button { edit.choice = choice } label: {
                    HStack {
                        Text(strings(choice.titleKey))
                        Spacer()
                        if edit.choice == choice { Image(systemName: "checkmark") }
                    }
                }
                .buttonStyle(.corptieActionRow)
                .accessibilityAddTraits(edit.choice == choice ? .isSelected : [])
            }
        } else {
            ProviderSegments(title: strings("权限"), expanded: true) {
                ForEach(choices, id: \.sandbox) { choice in
                    ProviderSegment(title: strings(choice.titleKey), selected: edit.choice == choice, expanded: true) {
                        edit.choice = choice
                    }
                    .accessibilityIdentifier("settings.defaults.permission.\(choice.sandbox)")
                }
            }
        }
    }

    private func saveButton(_ proposal: CreationSettingsDraft?) -> some View {
        let busy = state.busy(.creation)
        return Button {
            guard let proposal else { return }
            Task {
                if await state.saveCreation(proposal) { dismiss() }
                else { failed = true }
            }
        } label: {
            HStack {
                if busy { ProgressView() }
                Text(busy ? strings("正在保存…") : strings.format("保存到 %@", state.name))
                    .lineLimit(2).truncationMode(.middle)
            }
            .font(.body.weight(.semibold))
            .foregroundStyle(scheme == .dark ? Color.black : .white)
            .padding(.horizontal, 16).frame(maxWidth: .infinity, minHeight: 51)
            .background(Color.primary, in: Capsule()).contentShape(Capsule())
        }
        .buttonStyle(.corptieShaped).disabled(proposal == nil)
        .accessibilityIdentifier("settings.defaults.save")
    }
}
