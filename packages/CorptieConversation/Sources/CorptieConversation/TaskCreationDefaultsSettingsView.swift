import SwiftUI
import CorptieClientCore

extension SessionCreationScene {
    public var title: String {
        switch self {
        case .chat: "聊天会话"
        case .task: "普通任务会话"
        case .childTask: "子任务会话"
        case .shadow: "影子任务会话"
        case .projectChat: "项目讨论会话"
        case .temporaryProcessing: "临时处理会话"
        }
    }

    public var fallbackTitle: String { self == .shadow ? "跟随主会话" : "默认 Provider" }
}

extension TaskCreationSettings {
    public func title(for selection: SessionModelSelection, scene: SessionCreationScene) -> String {
        guard let id = selection.providerId else { return scene.fallbackTitle }
        guard let model = selection.model else { return providers.first { $0.id == id }?.name ?? id }
        return selectedProviderId == id ? models.first { $0.id == model }?.name ?? model : model
    }
}

/// All three sections belong to the active device. Only an opened model selector loads its catalog.
public struct ProviderCommonSettingsView<Selector: View>: View {
    @Environment(\.conversationStrings) private var strings
    @Environment(\.phoneProviderSettings) private var phone
    @Bindable private var state: ProviderCommonSettings
    private let selector: (SessionCreationScene, Binding<SessionModelSelection>, TaskCreationSettings) -> Selector
    @ScaledMetric(relativeTo: .body) private var fieldWidth: CGFloat = 225

    public init(state: ProviderCommonSettings,
                @ViewBuilder selector: @escaping (SessionCreationScene, Binding<SessionModelSelection>, TaskCreationSettings) -> Selector) {
        self.state = state
        self.selector = selector
    }

    @ViewBuilder private var creationSection: some View {
        if phone {
            PhoneCreationSettings(state: state, selector: selector) {
                sectionStatus(.creation)
            }
            .task(id: state.generation) { await state.load(.creation) }
        } else {
            Text("共用配置", bundle: .module).font(WorkbenchTypography.font(for: .sectionTitle))
                .accessibilityAddTraits(.isHeader)
            section(.creation, strings("新会话默认模型与权限")) {
                if let settings = state.catalog, let draft = Binding($state.creation) {
                    creationFields(draft, settings)
                }
            }
        }
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            creationSection
            Divider()
            section(.budget, strings("指令验证预算")) {
                if let budget = Binding($state.budget) {
                    VerificationBudgetSettingsView(budget: budget)
                }
            }
            Divider()
            section(.foundation, strings("底层能力模型")) {
                FoundationModelSettingsView(state: state)
            }
        }
    }

    private func section<Content: View>(_ section: ProviderCommonSettings.Section, _ title: String,
                                       @ViewBuilder fields: () -> Content) -> some View {
        ProviderSettingsRow(title) {
            VStack(alignment: .leading, spacing: 8) {
                if state.loaded(section) {
                    fields().disabled(state.readOnly(section) || state.busy(section))
                }
                sectionStatus(section)
            }
        }
        .task(id: state.generation) { await state.load(section) }
    }

    @ViewBuilder private func sectionStatus(_ section: ProviderCommonSettings.Section) -> some View {
        if state.busy(section) {
            ProgressView().controlSize(.small)
        } else if state.loaded(section) && state.readOnly(section) {
            Label(strings("当前设备配置只读"), systemImage: "lock").font(.caption)
        } else if state.changed(section) {
            HStack {
                Button(strings.format("保存到 %@", state.name)) { Task { await state.save(section) } }
                    .buttonStyle(.corptiePrimary)
                    .disabled(section == .foundation && state.validationError != nil)
                Button(strings("放弃并重新读取")) { Task { await state.load(section, discarding: true) } }
                    .buttonStyle(.corptieAction)
            }
        }
        if let text = state.notices[section], !state.changed(section) || !text.hasPrefix("已保存到 ") {
            Text(text == "已保存到 " + state.name ? strings.format("已保存到 %@", state.name) : strings(text))
                .font(.caption).foregroundStyle(.secondary)
            if phone, section == .creation, state.loaded(section), !state.changed(section),
               !state.busy(section), !text.hasPrefix("已保存到 ") {
                Button(strings("重新载入")) { Task { await state.load(section, discarding: true) } }
                    .buttonStyle(.corptieAction)
            }
        }
    }

    private func creationFields(_ draft: Binding<CreationSettingsDraft>, _ settings: TaskCreationSettings) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            LabeledContent(strings("设备默认权限")) {
                ComposerPermissionMenu(selection: draft.wrappedValue.permissions, disabled: false) {
                    draft.wrappedValue.permissions = $0
                }
            }
            LazyVGrid(columns: [GridItem(.adaptive(minimum: fieldWidth), spacing: 12, alignment: .topLeading)], spacing: 12) {
                ForEach(SessionCreationScene.allCases, id: \.self) { scene in
                    let selection = Binding(get: { draft.wrappedValue.value[scene] }, set: { value in
                        draft.wrappedValue.value[scene] = value
                    })
                    VStack(alignment: .leading, spacing: 3) {
                        Text(strings(scene.title)).font(.callout.weight(.medium))
                        selector(scene, selection, settings)
                        if scene == .shadow {
                            Text("权限跟随主会话", bundle: .module).font(.caption).foregroundStyle(.secondary)
                        } else {
                            permission(scene, draft, settings)
                        }
                    }
                }
            }
        }
    }

    private func permission(_ scene: SessionCreationScene, _ draft: Binding<CreationSettingsDraft>,
                            _ settings: TaskCreationSettings) -> some View {
        let custom = draft.wrappedValue.permissionOverrides[scene.rawValue]
        let supported = settings.allowsPermission(scene, selection: draft.wrappedValue.value[scene])
        return HStack(spacing: 4) {
            if supported {
                ComposerPermissionMenu(selection: custom ?? draft.wrappedValue.permissions, disabled: false) {
                    draft.wrappedValue.permissionOverrides[scene.rawValue] = $0
                }
                if custom == nil { Text("设备默认", bundle: .module).font(.caption).foregroundStyle(.secondary) }
            } else {
                Text("引擎不支持权限设置", bundle: .module).font(.caption).foregroundStyle(.secondary)
            }
            if custom != nil {
                Button(strings("恢复默认")) { draft.wrappedValue.permissionOverrides[scene.rawValue] = nil }
                    .buttonStyle(.corptieInline).font(.caption)
            }
        }
    }
}

/// Paired settings share the mobile composer's card and controls. Model lists
/// are requested only for the open card, never once per grid item.
public struct PairedDefaultsModelButton: View {
    @Environment(\.conversationStrings) private var strings
    @Environment(\.phoneProviderSettings) private var phone
    let scene: SessionCreationScene
    @Binding var selection: SessionModelSelection
    let settings: TaskCreationSettings
    let load: @MainActor (String) async throws -> TaskCreationSettings
    @State private var presented = false

    public init(scene: SessionCreationScene, selection: Binding<SessionModelSelection>,
                settings: TaskCreationSettings, load: @escaping @MainActor (String) async throws -> TaskCreationSettings) {
        self.scene = scene
        self._selection = selection
        self.settings = settings
        self.load = load
    }

    public var body: some View {
        let label = selection.providerId == nil && phone
            ? strings(scene.phoneFallback) : settings.title(for: selection, scene: scene)
        let fast = ComposerServiceTier.isFast(selection.serviceTier)
        Button { presented = true } label: {
            if phone {
                PhoneDefaultsModelRow(title: strings("模型与推理"), scene: scene, selection: selection, settings: settings)
            } else {
                ComposerModelMenuLabel(modelLabel: label,
                    reasoningShortLabel: selection.reasoningLevel.map(ComposerModelLabel.reasoningShort) ?? "",
                    isBusy: false, maxWidth: 128, showsSurface: false, isFast: fast)
                    .frame(minHeight: 44).contentShape(Rectangle())
            }
        }
        .buttonStyle(CorptieInlineButtonStyle(selected: presented))
        .accessibilityLabel([strings(scene.title), selection.providerId, label, selection.reasoningLevel, fast ? strings("Fast") : nil]
            .compactMap { $0 }.joined(separator: " · "))
        .accessibilityHint(Text("打开模型与推理设置", bundle: .module))
        .conversationCard(isPresented: $presented, mobileAlignment: .bottom, surface: .modelPicker) {
            let providers = settings.providers.map {
                ClientCatalogProvider(workspaceProvider: $0.id, name: $0.name, available: $0.available,
                    models: $0.supportsModels, reasoning: $0.supportsReasoning, serviceTier: $0.supportsServiceTier == true)
            }
            DraftModelPicker(providers: providers, selection: selection, active: nil, logo: { _ in nil },
                load: { id, refresh in
                    let value = !refresh && settings.selectedProviderId == id ? settings : try await load(id)
                    guard value.selectedProviderId == id, value.modelError == nil else { throw ClientConnectionError.invalidResponse }
                    return ClientProviderModels(settings: value, scene: scene)
                }, select: { value, _ in selection = value },
                resetTitle: strings(phone ? scene.phoneFallback : scene.fallbackTitle),
                fallbackProvider: settings.defaultProviderId)
        }
    }
}
