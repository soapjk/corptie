import SwiftUI
import CorptieClientCore

/// A card owns one draft. Returning to the initial model restores its overrides,
/// including an unset value for a setting that follows the host default.
struct ModelPickerDraft {
    let initial: SessionModelSelection
    private(set) var value: SessionModelSelection

    init(_ selection: SessionModelSelection) {
        initial = selection
        value = selection
    }

    mutating func choose(provider: String, model: String?) {
        if value.providerId == provider && value.model == model { return }
        value = initial.providerId == provider && initial.model == model
            ? initial : .init(providerId: provider, model: model)
    }

    mutating func reset() { value = .init() }

    private var initialModel: Bool {
        value.providerId == initial.providerId && value.model == initial.model
    }

    mutating func reason(_ level: String, preset: String?) {
        if initialModel, level == (initial.reasoningLevel ?? preset) {
            value.reasoningLevel = initial.reasoningLevel
        } else {
            value.reasoningLevel = level == preset ? nil : level
        }
    }

    mutating func changeTier(_ id: String) {
        if initialModel, ComposerServiceTier.isFast(id) == ComposerServiceTier.isFast(initial.serviceTier) {
            value.serviceTier = initial.serviceTier
        } else {
            value.serviceTier = id == "default" && !initialModel ? nil : id
        }
    }

    /// A running session may carry the old model's settings across a switch.
    /// Apply the displayed defaults only if the new model actually offers them.
    func liveSelection(in catalog: ClientProviderModels?, provider: ClientCatalogProvider?) -> SessionModelSelection {
        guard !initialModel, let provider, let catalog, let model = catalog.models.first(where: { $0.id == value.model })
        else { return value }
        var result = value
        if result.reasoningLevel == nil, provider.supports("configuration.reasoning.switch") {
            let preset = model.id == catalog.currentModel ? catalog.currentReasoningLevel : nil
            result.reasoningLevel = ReasoningSliderSteps(levels: model.reasoningLevels ?? [], current: preset,
                                                         defaultLevel: model.defaultReasoningLevel).current
        }
        if result.serviceTier == nil, provider.supports("configuration.serviceTier.switch"),
           ComposerServiceTier.fastID(model.serviceTiers) != nil {
            result.serviceTier = "default"
        }
        return result
    }

    func canApply(in models: ClientProviderModels?, provider: ClientCatalogProvider?) -> Bool {
        guard value != initial else { return false }
        if value.providerId == nil { return value == SessionModelSelection() }
        guard let provider, provider.id == value.providerId, provider.isExecutionEnabled else { return false }
        let modelID = value.effectiveModel(in: models)
        let model = models?.models.first { $0.id == modelID }
        if !initialModel, value.model != nil, model == nil || !provider.supports("configuration.model.switch") { return false }
        if let level = value.reasoningLevel, !initialModel || level != initial.reasoningLevel {
            guard provider.supports("configuration.reasoning.switch"), model?.reasoningLevels?.contains(level) == true else { return false }
        }
        if let tier = value.serviceTier, !initialModel || tier != initial.serviceTier {
            guard provider.supports("configuration.serviceTier.switch"),
                  tier == "default" || ComposerServiceTier.fastID(model?.serviceTiers) == tier else { return false }
        }
        return true
    }
}

#if os(iOS)
/// Live sessions, creation and paired preferences share the same editor. Only
/// the host closure at the confirmation boundary can update the caller.
public struct MobileConversationModelPicker: View {
    @Binding private var search: String
    private let providers: [ClientCatalogProvider]
    private let selection: SessionModelSelection
    private let active: ClientProviderModels?
    private let session: ClientComposerConfiguration?
    private let resetTitle: String?
    private let fallbackProvider: String?
    private let blocked: Bool
    private let notice: String?
    private let load: @MainActor (String, Bool) async throws -> (ClientProviderModels, ClientCatalogProvider?)
    private let confirm: @MainActor (SessionModelSelection, ClientProviderModels?) async throws -> Void

    @State private var draft: ModelPickerDraft
    @State private var revision = 0
    @State private var downloaded: (id: String, models: ClientProviderModels, provider: ClientCatalogProvider?)?
    @State private var loadFailed = false
    @State private var loading = false
    @State private var saving = false
    @State private var failure: String?
    @FocusState private var searching: Bool
    @Environment(\.dismiss) private var dismiss
    @Environment(\.locale) private var locale
    @Environment(\.colorScheme) private var scheme
    @Environment(\.verticalSizeClass) private var heightClass
    @Environment(\.dynamicTypeSize) private var typeSize

    public init(search: Binding<String>, providers: [ClientCatalogProvider], selection: SessionModelSelection,
                catalog: ClientProviderModels?, session: ClientComposerConfiguration? = nil,
                resetTitle: String? = nil, fallbackProvider: String? = nil,
                blocked: Bool = false, notice: String? = nil,
                load: @escaping @MainActor (String, Bool) async throws -> (ClientProviderModels, ClientCatalogProvider?),
                confirm: @escaping @MainActor (SessionModelSelection, ClientProviderModels?) async throws -> Void) {
        _search = search
        self.providers = providers
        self.selection = selection
        self.active = catalog
        self.session = session
        self.resetTitle = resetTitle
        self.fallbackProvider = fallbackProvider
        self.blocked = blocked
        self.notice = notice
        self.load = load
        self.confirm = confirm
        _draft = State(initialValue: ModelPickerDraft(selection))
    }

    private var target: String { draft.value.providerId ?? fallbackProvider ?? "" }
    private var current: Bool { target == selection.providerId }
    private var provider: ClientCatalogProvider? {
        guard let item = providers.first(where: { $0.id == target }), item.isExecutionEnabled else { return nil }
        if downloaded?.id == target, let detail = downloaded?.provider { return detail }
        return item
    }
    private var catalog: ClientProviderModels? {
        if downloaded?.id == target { return downloaded?.models }
        return current ? active : nil
    }
    private var needsCatalog: Bool {
        session != nil || provider?.supports("configuration.model.list") == true
    }
    private var changed: Bool {
        guard !blocked, !saving, draft.initial == selection else { return false }
        if draft.value.providerId != nil, loading || loadFailed || (needsCatalog && catalog == nil) { return false }
        return draft.canApply(in: catalog, provider: provider)
    }

    public var body: some View {
        VStack(spacing: 0) {
            if heightClass == .compact || typeSize.isAccessibilitySize {
                // In landscape or at very large text sizes keep the submit action reachable.
                ScrollView {
                    LazyVStack(spacing: 0) {
                        heading
                        searchBar
                        modelRows
                        options
                    }
                }.scrollDismissesKeyboard(.immediately)
            } else {
                if !searching { heading }
                searchBar
                ScrollView {
                    LazyVStack(spacing: 0) { modelRows }
                }
                .id(target)
                .scrollDismissesKeyboard(.immediately)
                .frame(minHeight: 48)
                options
            }
            if let message = failure ?? notice {
                Text(message).font(.footnote).foregroundStyle(.secondary).lineLimit(3)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(.bottom, 6)
            }
            confirmButton
        }
        .padding(.horizontal, 17)
        .padding(.bottom, 17)
        .frame(maxWidth: 460, maxHeight: 494)
        .disabled(saving)
        .task(id: [target, String(revision)]) { await fetch() }
        .onChange(of: selection) { _, next in
            // On a partial commit the next edit must start with confirmed values.
            draft = ModelPickerDraft(next)
            downloaded = nil
        }
    }

    private var heading: some View {
        VStack(spacing: 0) {
            HStack {
                Text("切换模型", bundle: .module).font(.title3.weight(.semibold)).padding(.leading, 5)
                Spacer()
                Button { dismiss() } label: {
                    Image(systemName: "xmark").font(.subheadline.weight(.semibold)).foregroundStyle(.secondary)
                        .frame(width: 32, height: 32).background(Color.primary.opacity(0.06), in: Circle())
                        .frame(width: 44, height: 44).contentShape(Rectangle())
                }.buttonStyle(.corptieShaped).accessibilityLabel(Text("关闭", bundle: .module))
                    .accessibilityIdentifier("model-picker-close")
            }.frame(minHeight: 56)
            ViewThatFits(in: .horizontal) {
                providerStrip
                ScrollView(.horizontal, showsIndicators: false) { providerStrip }
            }.padding(.horizontal, -5)
        }
    }

    private var providerStrip: some View {
        HStack(spacing: 4) {
            ForEach(providers) { item in
                let selected = target == item.id
                Button {
                    guard !selected || draft.value.providerId == nil else { return }
                    if item.id == selection.providerId {
                        draft = ModelPickerDraft(selection)
                    } else {
                        draft.choose(provider: item.id, model: nil)
                    }
                    search = ""
                    failure = nil
                    loadFailed = false
                    revision = 0
                } label: {
                    VStack(spacing: 6) {
                        if let icon = ConversationProviderIcon(provider: item.id) {
                            Image(icon.mobileAsset).resizable().scaledToFit()
                                .frame(width: 34, height: 34)
                                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                        } else {
                            Image(systemName: "cpu").font(.title2).frame(width: 34, height: 34)
                        }
                        Text(item.displayName == "Google Antigravity" ? "Antigravity" : item.displayName)
                            .font(.caption.weight(selected ? .semibold : .medium))
                            .lineLimit(1).minimumScaleFactor(0.85)
                            .foregroundStyle(selected ? ComposerPalette.modelAccent : Color.primary)
                    }
                    .frame(minWidth: 77, maxWidth: .infinity, minHeight: 76)
                    .background(ComposerPalette.modelAccent.opacity(selected ? 0.13 : 0),
                                in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.corptieShaped)
                .accessibilityLabel(item.displayName)
                .accessibilityAddTraits(selected ? .isSelected : [])
                .disabled(!item.isExecutionEnabled)
            }
        }
    }

    private var searchBar: some View {
        HStack(spacing: 6) {
            HStack(spacing: 7) {
                Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                TextField(String(localized: "搜索模型", bundle: .module, locale: locale), text: $search)
                    .textFieldStyle(.plain).focused($searching).autocorrectionDisabled()
                    .textInputAutocapitalization(.never).submitLabel(.done)
            }
            .padding(.horizontal, 13).frame(minHeight: 40)
            .background(Color.primary.opacity(0.06), in: Capsule())
            Button {
                searching = false
                failure = nil
                revision += 1
            } label: {
                Image(systemName: "arrow.clockwise").font(.body.weight(.medium))
                    .frame(width: 40, height: 40).background(Color.primary.opacity(0.06), in: Circle())
                    .frame(width: 44, height: 44).contentShape(Rectangle())
            }.buttonStyle(.corptieShaped).accessibilityLabel(Text("刷新模型", bundle: .module))
                .accessibilityIdentifier("model-picker-refresh")
        }.padding(.top, 12).padding(.bottom, 6)
    }

    @ViewBuilder private var modelRows: some View {
        if let resetTitle {
            ConversationModelRow(resetTitle, selected: draft.value.providerId == nil) {
                draft.reset()
                search = ""
                searching = false
                failure = nil
            }
        }
        if let provider {
            if session == nil {
                ConversationModelRow(String(localized: "默认模型", bundle: .module, locale: locale),
                                     selected: draft.value.providerId != nil && draft.value.model == nil) {
                    choose(nil)
                }
            }
            if loading {
                ProgressView().padding()
            } else if loadFailed {
                Text("模型列表暂不可用，请刷新重试。", bundle: .module).font(.footnote).padding(.vertical, 8)
            } else if let catalog {
                let matches = search.isEmpty ? catalog.models : catalog.models.filter {
                    $0.name.localizedCaseInsensitiveContains(search) || $0.id.localizedCaseInsensitiveContains(search)
                }
                let selected = session == nil ? draft.value.model : draft.value.effectiveModel(in: catalog)
                ForEach(matches) { item in
                    ConversationModelRow(item.name, selected: selected == item.id) { choose(item.id) }
                        .disabled(!provider.supports("configuration.model.switch"))
                    if item.id != matches.last?.id { Divider().padding(.horizontal, 6) }
                }
                if matches.isEmpty {
                    Text("没有匹配的模型", bundle: .module).font(.footnote).foregroundStyle(.secondary).padding(.vertical, 8)
                }
            } else if needsCatalog {
                ProgressView().padding()
            } else {
                Text("此执行引擎仅支持默认模型。", bundle: .module).font(.footnote)
            }
        } else {
            Text("此执行引擎暂不可用。", bundle: .module).font(.footnote)
        }
    }

    private func choose(_ id: String?) {
        draft.choose(provider: target, model: id)
        searching = false
        failure = nil
    }

    @ViewBuilder private var options: some View {
        if !loading, !loadFailed, let provider, let catalog, draft.value.providerId != nil, resetTitle == nil || draft.value.model != nil {
            let modelID = draft.value.effectiveModel(in: catalog)
            let model = catalog.models.first { $0.id == modelID }
            let action = current ? session?.switchServiceTier : nil
            let fast = provider.supports("configuration.serviceTier.switch")
                ? ComposerServiceTier(tiers: model?.serviceTiers, current: draft.value.serviceTier,
                                      available: action?.available ?? true, reason: action?.reason) : nil
            let toggle = ConversationFastModeToggle(mode: fast, hint: fastHint(fast)) { draft.changeTier($0) }
            Divider()
            if let model, let levels = model.reasoningLevels, !levels.isEmpty,
               provider.supports("configuration.reasoning.switch") {
                let preset = (model.id == catalog.currentModel ? catalog.currentReasoningLevel : nil)
                    ?? model.defaultReasoningLevel
                let defaultLevel = ReasoningSliderSteps(levels: levels, current: preset).current
                ConversationReasoningSlider(String(localized: "推理强度", bundle: .module, locale: locale),
                    levels: levels, current: draft.value.reasoningLevel, defaultLevel: defaultLevel,
                    fastMode: toggle, label: levelName) { level in
                        draft.reason(level, preset: defaultLevel)
                    }
                    .id([target, model.id])
            } else {
                HStack {
                    Text(reasoningHint(current ? session?.switchReasoning.reason : nil))
                        .font(.caption).foregroundStyle(.secondary)
                    Spacer(minLength: 0)
                    toggle
                }
            }
        }
    }

    private func levelName(_ value: String) -> String {
        guard locale.language.languageCode?.identifier == "zh" else { return ComposerModelLabel.reasoningTitle(value) }
        switch value.lowercased() {
        case "off": return "关闭"
        case "low": return "低"
        case "medium": return "中"
        case "high": return "高"
        case "xhigh": return "极高"
        case "max": return "最高"
        default: return value
        }
    }

    private func fastHint(_ fast: ComposerServiceTier?) -> String {
        if fast?.available == true { return String(localized: "可能消耗更多额度或产生更高费用。", bundle: .module, locale: locale) }
        if fast?.reason == "SESSION_BUSY" { return "本轮结束后可切换 Fast 模式。" }
        return "当前模型或会话暂不支持 Fast 模式。"
    }

    private func reasoningHint(_ reason: String?) -> String {
        switch reason {
        case "SESSION_NOT_READY": "会话尚未就绪，请稍后重试。"
        case "SESSION_CONFIGURATION_LOCKED": "会话配置已锁定，暂时无法切换推理强度。"
        case "CAPABILITY_UNSUPPORTED": "当前 Provider 不支持切换推理强度。"
        default: "当前模型没有可用的推理选项。"
        }
    }

    private var confirmButton: some View {
        let enabled = changed
        return Button {
            guard enabled, !saving else { return }
            searching = false
            saving = true
            failure = nil
            let models = catalog
            let proposal = session == nil ? draft.value : draft.liveSelection(in: models, provider: provider)
            Task { @MainActor in
                defer { saving = false }
                do {
                    try await confirm(proposal, models)
                    dismiss()
                } catch {
                    failure = error.localizedDescription
                }
            }
        } label: {
            Group {
                if saving { ProgressView().tint(scheme == .dark ? .black : .white) }
                else { Text("确认", bundle: .module).font(.body.weight(.semibold)) }
            }
            .foregroundStyle(enabled ? (scheme == .dark ? Color.black : .white) : Color.secondary)
            .frame(maxWidth: .infinity, minHeight: 44)
            .background(Color.primary.opacity(enabled || saving ? 1 : 0.15), in: Capsule())
            .contentShape(Capsule())
        }
        .buttonStyle(.corptieShaped)
        .accessibilityLabel(Text("确认", bundle: .module))
        .accessibilityIdentifier("model-picker-confirm")
        .disabled(!enabled)
        .padding(.top, 8)
    }

    private func fetch() async {
        let id = target
        loadFailed = false
        loading = false
        downloaded = nil
        guard provider != nil, needsCatalog, revision > 0 || !current || active?.models.isEmpty != false else { return }
        loading = true
        defer { if !Task.isCancelled { loading = false } }
        do {
            let (models, detail) = try await load(id, revision > 0)
            guard !Task.isCancelled, target == id else { return }
            if !current || session == nil { downloaded = (id, models, detail) }
            if session != nil, !current, draft.value.model == nil, let model = models.currentModel,
               detail?.supports("configuration.model.switch") == true, models.models.contains(where: { $0.id == model }) {
                draft.choose(provider: id, model: model)
            }
        } catch {
            if !Task.isCancelled { loadFailed = true }
        }
    }
}
#endif
