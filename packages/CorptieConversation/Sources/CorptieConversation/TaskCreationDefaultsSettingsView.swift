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

/// One catalog read for the grid. Each platform supplies its composer control.
/// The desktop host owns the draft until Save Settings, paired clients save here.
public struct TaskCreationDefaultsSettingsView<Selector: View>: View {
    @Environment(\.conversationStrings) private var strings
    private let load: @MainActor (String?) async throws -> TaskCreationSettings
    private let save: @MainActor (TaskCreationDefaults) async throws -> TaskCreationSettings
    private let externalDraft: Binding<TaskCreationDefaults>?
    private let selector: (SessionCreationScene, Binding<SessionModelSelection>, TaskCreationSettings) -> Selector
    @State private var catalog: TaskCreationSettings?
    @State private var localDraft = TaskCreationDefaults()
    @State private var busy = false
    @State private var notice = ""
    @ScaledMetric(relativeTo: .caption) private var cardWidth: CGFloat = 140
    @ScaledMetric(relativeTo: .body) private var fieldWidth: CGFloat = 246

    public init(load: @escaping @MainActor (String?) async throws -> TaskCreationSettings,
                save: @escaping @MainActor (TaskCreationDefaults) async throws -> TaskCreationSettings,
                draft: Binding<TaskCreationDefaults>? = nil,
                @ViewBuilder selector: @escaping (SessionCreationScene, Binding<SessionModelSelection>, TaskCreationSettings) -> Selector) {
        self.load = load
        self.save = save
        self.externalDraft = draft
        self.selector = selector
    }

    public var body: some View {
        Group {
            if externalDraft != nil {
                ProviderSettingsRow(strings("新会话默认模型")) { fields }
            } else {
                fields
            }
        }
        .task { if catalog == nil { await refresh() } }
    }

    private var fields: some View {
        VStack(alignment: .leading, spacing: 8) {
            if externalDraft == nil {
                header
            } else if busy {
                ProgressView().controlSize(.small)
            }
            if let catalog {
                if catalog.readOnly == true {
                    Text("Development 预览只读，无法更改模型。", bundle: .module).font(.caption).foregroundStyle(.secondary)
                }
                let inline = externalDraft != nil
                LazyVGrid(columns: [GridItem(.adaptive(minimum: inline ? fieldWidth : cardWidth),
                                             spacing: inline ? 16 : 8, alignment: .leading)], spacing: 8) {
                    ForEach(SessionCreationScene.allCases, id: \.self) { scene in
                        let control = selector(scene, selection(scene), catalog)
                            .accessibilityIdentifier("settings.taskDefaults.\(scene.rawValue)")
                        if inline {
                            LabeledContent { control } label: { Text(scene.title) }
                                .frame(minHeight: 28)
                        } else {
                            VStack(spacing: 2) {
                                Text(scene.title).font(.caption.weight(.medium)).foregroundStyle(.secondary)
                                control
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 6)
                            .background(.primary.opacity(0.045), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                            .accessibilityElement(children: .contain)
                        }
                    }
                }
                .disabled(busy || catalog.readOnly == true)
                if inline && catalog.readOnly != true {
                    Text("更改后，点击页面底部的“保存设置”。", bundle: .module)
                        .font(WorkbenchTypography.font(for: .help)).foregroundStyle(.secondary)
                }
            } else if !busy && !notice.isEmpty {
                Button(strings("重新加载")) { Task { await refresh() } }.buttonStyle(.corptieActionRow)
            }
            if !notice.isEmpty {
                Text(notice).font(WorkbenchTypography.font(for: .help)).foregroundStyle(.secondary)
            }
        }
    }

    private var header: some View {
        HStack {
            Text("新会话默认模型", bundle: .module).font(WorkbenchTypography.font(for: .cardTitle))
            Spacer(minLength: 4)
            if busy { ProgressView().controlSize(.small) }
            if let catalog, catalog.readOnly != true {
                Button(strings("保存")) { Task { await persist() } }
                    .buttonStyle(.corptiePrimary)
                    .disabled(busy || localDraft == catalog.value)
            }
        }
    }

    private func selection(_ scene: SessionCreationScene) -> Binding<SessionModelSelection> {
        let draft = externalDraft ?? $localDraft
        return Binding(get: { draft.wrappedValue[scene] }, set: { value in
            guard !busy, catalog?.readOnly != true else { return }
            draft.wrappedValue[scene] = value
            notice = ""
        })
    }

    @MainActor private func refresh() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let result = try await load(nil)
            guard !Task.isCancelled else { return }
            catalog = result
            if externalDraft == nil { localDraft = result.value }
            notice = ""
        } catch {
            if !Task.isCancelled { notice = "读取模型设置失败，请检查连接后重试。" }
        }
    }

    @MainActor private func persist() async {
        guard !busy, externalDraft == nil, catalog?.readOnly != true else { return }
        busy = true
        defer { busy = false }
        do {
            let result = try await save(localDraft)
            catalog = result
            localDraft = result.value
            notice = "已保存"
        } catch { notice = "保存失败，已保留修改。请检查连接及模型是否可用。" }
    }
}

/// Paired settings share the mobile composer's card and controls. Model lists
/// are requested only for the open card, never once per grid item.
public struct PairedDefaultsModelButton: View {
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
        let label = settings.title(for: selection, scene: scene)
        let fast = ComposerServiceTier.isFast(selection.serviceTier)
        Button { presented = true } label: {
            ComposerModelMenuLabel(modelLabel: label,
                reasoningShortLabel: selection.reasoningLevel.map(ComposerModelLabel.reasoningShort) ?? "",
                isBusy: false, maxWidth: 128, showsSurface: false, isFast: fast)
                .frame(minHeight: 44).contentShape(Rectangle())
        }
        .buttonStyle(CorptieInlineButtonStyle(selected: presented))
        .accessibilityLabel([scene.title, selection.providerId, label, selection.reasoningLevel, fast ? "Fast" : nil]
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
                }, select: { value, _ in selection = value }, resetTitle: scene.fallbackTitle,
                fallbackProvider: settings.defaultProviderId)
        }
    }
}
