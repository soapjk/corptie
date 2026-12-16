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
    private let load: @MainActor (String?) async throws -> TaskCreationSettings
    private let save: @MainActor (TaskCreationDefaults) async throws -> TaskCreationSettings
    private let externalDraft: Binding<TaskCreationDefaults>?
    private let selector: (SessionCreationScene, Binding<SessionModelSelection>, TaskCreationSettings) -> Selector
    @State private var catalog: TaskCreationSettings?
    @State private var localDraft = TaskCreationDefaults()
    @State private var busy = false
    @State private var notice = ""
    @ScaledMetric(relativeTo: .caption) private var cardWidth: CGFloat = 140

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
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("新会话默认模型").font(WorkbenchTypography.font(for: .cardTitle))
                Spacer(minLength: 4)
                if busy { ProgressView().controlSize(.small) }
                if externalDraft == nil, let catalog, catalog.readOnly != true {
                    Button("保存") { Task { await persist() } }
                        .buttonStyle(.corptiePrimary)
                        .disabled(busy || localDraft == catalog.value)
                }
            }
            if let catalog {
                if catalog.readOnly == true {
                    Text("Development 预览只读，无法更改模型。").font(.caption).foregroundStyle(.secondary)
                }
                LazyVGrid(columns: [GridItem(.adaptive(minimum: cardWidth), spacing: 8)], spacing: 8) {
                    ForEach(SessionCreationScene.allCases, id: \.self) { scene in
                        VStack(spacing: 2) {
                            Text(scene.title).font(.caption.weight(.medium)).foregroundStyle(.secondary)
                            selector(scene, selection(scene), catalog)
                                .accessibilityIdentifier("settings.taskDefaults.\(scene.rawValue)")
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 6)
                        .background(.primary.opacity(0.045), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .accessibilityElement(children: .contain)
                    }
                }
                .disabled(busy || catalog.readOnly == true)
            } else if !busy && !notice.isEmpty {
                Button("重新加载") { Task { await refresh() } }.buttonStyle(.corptieAction)
            }
            if !notice.isEmpty {
                Text(notice).font(WorkbenchTypography.font(for: .help)).foregroundStyle(.secondary)
            }
        }
        .task { if catalog == nil { await refresh() } }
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
        .accessibilityHint("打开模型与推理设置")
        .conversationCard(isPresented: $presented, surface: .solidWhite) {
            PairedDefaultsPicker(scene: scene, selection: $selection, settings: settings, load: load)
        }
    }
}

private struct PairedDefaultsPicker: View {
    let scene: SessionCreationScene
    @Binding var selection: SessionModelSelection
    let settings: TaskCreationSettings
    let load: @MainActor (String) async throws -> TaskCreationSettings
    @State private var browsed: String?
    @State private var search = ""
    @State private var revision = 0
    @State private var catalog: TaskCreationSettings?
    @State private var failed = false

    private var target: String { browsed ?? selection.providerId ?? settings.defaultProviderId ?? "" }
    private var provider: TaskCreationSettings.Provider? { settings.providers.first { $0.id == target } }
    private var models: [TaskCreationSettings.Model] {
        catalog?.selectedProviderId == target ? catalog?.models ?? [] : []
    }

    var body: some View {
        ConversationModelPicker(search: $search, searchTitle: "搜索模型", refreshTitle: "刷新模型",
                                refresh: { revision += 1 }) {
            Button(scene.fallbackTitle) { selection = .init(); browsed = nil; search = "" }
                .buttonStyle(.corptieLink).font(.caption).padding(6)
            ForEach(settings.providers) { item in
                Button {
                    browsed = item.id
                    search = ""
                } label: {
                    Text(item.name).lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                        .padding(6).contentShape(Rectangle())
                }
                .buttonStyle(.corptieRow(selected: target == item.id))
                .accessibilityAddTraits(target == item.id ? .isSelected : [])
                .disabled(!item.available)
            }
        } models: {
            if provider?.available == true {
                Button("默认模型") { selection = .init(providerId: target) }.buttonStyle(.corptieLink)
                let matches = models.filter { search.isEmpty || $0.name.localizedCaseInsensitiveContains(search)
                    || $0.id.localizedCaseInsensitiveContains(search) }
                ForEach(matches) { model in
                    let current = target == selection.providerId && selection.model == model.id
                    ConversationModelRow(model.name, selected: current) {
                        if !current { selection = .init(providerId: target, model: model.id) }
                    }
                }
                if provider?.supportsModels == false { Text("此 Provider 仅支持默认模型。").font(.caption) }
                else if failed { Text("模型列表暂不可用，请刷新重试。").font(.caption) }
                else if catalog?.selectedProviderId != target { ProgressView().controlSize(.small) }
                else if matches.isEmpty { Text("没有匹配的模型").foregroundStyle(.secondary) }
            } else { Text("此 Provider 暂不可用。").font(.caption) }
        } options: {
            if target == selection.providerId, let model = models.first(where: { $0.id == selection.model }) {
                HStack(alignment: .bottom, spacing: 8) {
                    if provider?.supportsServiceTier == true,
                       let mode = ComposerServiceTier(tiers: model.serviceTiers, current: selection.serviceTier, available: true) {
                        ConversationFastModeToggle(mode: mode, hint: "可能消耗更多额度或产生更高费用。") {
                            selection.serviceTier = $0
                        }
                    }
                    if provider?.supportsReasoning == true && !model.reasoningLevels.isEmpty {
                        ConversationReasoningSlider("推理强度", levels: model.reasoningLevels,
                            current: selection.reasoningLevel, defaultLevel: model.defaultReasoningLevel,
                            label: { level in
                                let title = ComposerModelLabel.reasoningTitle(level)
                                return level == model.defaultReasoningLevel ? "默认 · " + title : title
                            }, select: { level in
                                selection.reasoningLevel = level == model.defaultReasoningLevel ? nil : level
                            })
                            .id(model.id)
                    }
                }
            }
        }
        .frame(idealWidth: 363, maxWidth: 363, idealHeight: 285, maxHeight: 285)
        .task(id: "\(target):\(revision)") {
            failed = false
            catalog = nil
            guard provider?.available == true, provider?.supportsModels == true else { return }
            do {
                let result = revision == 0 && settings.selectedProviderId == target ? settings : try await load(target)
                guard !Task.isCancelled else { return }
                catalog = result
                failed = result.modelError != nil
            } catch {
                if !Task.isCancelled { failed = true }
            }
        }
    }
}
