import SwiftUI
import CorptieClientCore
import CorptieConversation

extension TaskSession {
    func reasoningTarget(defaultModel: String) -> ComposerReasoningChanges.Target {
        .init(sessionID: id, provider: external?.provider, routingVersion: external?.routingVersion ?? routingVersion,
              modelID: external?.currentModel ?? defaultModel)
    }
}

extension BackendClient {
    func composerReasoningLevel(_ session: TaskSession, modelID: String) -> String? {
        let target = session.reasoningTarget(defaultModel: modelID)
        if let pending = composerReasoningChanges[target] { return pending }
        // The command commits to appState before the retained page receives its next render inputs.
        guard let live = appState.session(session.id), live.reasoningTarget(defaultModel: modelID) == target else {
            return session.external?.currentReasoningLevel
        }
        return live.external?.currentReasoningLevel
    }

    func selectComposerReasoning(_ value: String, session: TaskSession, modelID: String, catalog: ProviderCatalogStore,
                                 canAct: @escaping () -> Bool, onFailure: @escaping (String) -> Void) {
        guard composerReasoningLevel(session, modelID: modelID) != value else { return }
        let backend = self
        let target = session.reasoningTarget(defaultModel: modelID)
        backend.composerReasoningChanges.select(value, for: target) {
            // A queued choice may outlive the card or the session's original binding.
            guard canAct(), !backend.isSwitchingModel, !backend.isSwitchingReasoning,
                  let live = backend.appState.session(session.id), live.canSwitchReasoningNow,
                  live.external?.providerSwitchInFlight != true,
                  live.reasoningTarget(defaultModel: catalog.defaultModel(for: live.external?.provider) ?? modelID) == target,
                  catalog.models(for: live.external?.provider).first(where: { $0.id == modelID })?.reasoningLevels?.contains(value) == true
            else { throw ClientDetailConfigurationFailure.unavailable }
            let result = try await backend.configureComposer(session: live, setting: .reasoning(value))
            guard result.reasoningTarget(defaultModel: modelID) == target, result.external?.currentReasoningLevel == value,
                  backend.appState.session(session.id)?.external?.currentReasoningLevel == value else {
                throw BackendError.message(L10n("The reasoning response did not match the current session."))
            }
        } onFailure: { error in
            if canAct(), backend.appState.session(session.id)?.reasoningTarget(defaultModel: modelID) == target {
                onFailure(error.localizedDescription)
            }
        }
    }
}

enum ComposerModelPickerContext {
    case session(TaskSession)
    case draft(provider: String, reasoning: Binding<String?>, serviceTier: Binding<String>, select: (String, String) -> Void)

    var session: TaskSession? {
        if case .session(let value) = self { return value }
        return nil
    }

    var provider: String? {
        switch self {
        case .session(let session): session.external?.provider
        case .draft(let provider, _, _, _): provider
        }
    }
}

/// The settings grid uses the composer's draft mode. It never reconfigures a
/// running session or replaces that session's cached models while browsing.
struct SettingsComposerModelButton: View {
    let scene: SessionCreationScene
    @Binding var selection: SessionModelSelection
    let settings: TaskCreationSettings
    let common: ProviderCommonSettings
    let backend: BackendClient
    @State private var chosen: (provider: String, model: CodexModel)?

    private var provider: String { selection.providerId ?? settings.defaultProviderId ?? "" }
    private var title: String {
        if let chosen, chosen.provider == provider, chosen.model.id == selection.model { return chosen.model.name }
        return settings.title(for: selection, scene: scene)
    }

    private var initialModels: [CodexModel] {
        guard provider == settings.selectedProviderId, settings.modelError == nil else { return [] }
        return settings.models.map {
            .init(id: $0.id, name: $0.name, description: nil, defaultReasoningLevel: $0.defaultReasoningLevel,
                  reasoningLevels: $0.reasoningLevels, serviceTiers: $0.serviceTiers)
        }
    }

    var body: some View {
        let providers = settings.providers.map {
            AgentProviderDescriptor(workspaceProvider: $0.id, name: $0.name, available: $0.available,
                                    models: $0.supportsModels, reasoning: $0.supportsReasoning,
                                    serviceTier: $0.supportsServiceTier == true)
        }
        let reasoning = selection.reasoningLevel.map(ComposerModelLabel.reasoningShort) ?? ""
        let fast = ComposerServiceTier.isFast(selection.serviceTier)
        let description = [scene.title, selection.providerId, title, selection.reasoningLevel, fast ? "Fast" : nil]
            .compactMap { $0 }.joined(separator: " · ")
        ComposerModelPickerButton(currentProvider: selection.providerId ?? "", providers: providers,
                                  currentModelLabel: title, reasoning: reasoning,
                                  serviceTier: selection.serviceTier, maxWidth: 128) {
            ComposerProviderModelPicker(context: .draft(provider: provider, reasoning: $selection.reasoningLevel,
                serviceTier: Binding(get: { selection.serviceTier ?? "default" }, set: { selection.serviceTier = $0 }),
                select: { id, model in
                    let modelID = model.isEmpty ? nil : model
                    if id != selection.providerId || modelID != selection.model {
                        selection = .init(providerId: id, model: modelID)
                    }
                }), activeModels: initialModels, activeModelID: selection.model ?? "",
                catalog: backend.modelCatalog, backend: backend, canAct: { settings.readOnly != true },
                defaults: .init(providers: providers, load: { id in
                    ClientProviderModels(settings: try await common.models(id), scene: scene)
                }, resetTitle: scene.fallbackTitle,
                                reset: { selection = .init() }, onChoice: { chosen = ($0, $1) }))
        }
        .accessibilityLabel(description)
        .accessibilityHint(L10n("选择 Provider、模型、推理强度和极速模式"))
        .help(description)
    }
}

/// Browsing is local to the open card. Only choosing a model changes the session.
struct ComposerProviderModelPicker: View {
    struct Defaults {
        let providers: [AgentProviderDescriptor]
        let load: @MainActor (String) async throws -> CodexModelsResponse
        let resetTitle: String
        let reset: () -> Void
        let onChoice: (String, CodexModel) -> Void
    }
    let context: ComposerModelPickerContext
    let activeModels: [CodexModel]
    let activeModelID: String
    @ObservedObject var catalog: ProviderCatalogStore
    let backend: BackendClient
    let canAct: () -> Bool
    var defaults: Defaults? = nil
    @State private var browsed: String?
    @State private var search = ""
    @State private var downloaded: CodexModelsResponse?
    @State private var loadedID: String?
    @State private var reload = 0
    @State private var applying = false
    @State private var pendingModelID: String?
    @State private var note: String?
    @State private var loadError: String?

    private var providers: [AgentProviderDescriptor] {
        defaults?.providers ?? catalog.agentProviders.filter { ($0.isExecutionEnabled && $0.supports("session.create")) || (context.session != nil && $0.matches(context.provider)) }
    }
    private var active: String {
        if defaults != nil { return context.provider ?? "" }
        return catalog.agentProviders.canonicalProviderId(for: context.provider) ?? context.provider ?? ""
    }
    private var target: String { browsed ?? active }
    private var current: Bool { target == active }
    private var list: [CodexModel] {
        loadedID == target ? downloaded?.models ?? [] : (current ? activeModels : [])
    }
    private var choices: [CodexModel] {
        return search.isEmpty ? list : list.filter {
            $0.name.localizedCaseInsensitiveContains(search) || $0.id.localizedCaseInsensitiveContains(search)
        }
    }

    @State private var loading = false

    private var selectedID: String {
        if !activeModelID.isEmpty { return activeModelID }
        return (loadedID == target ? downloaded?.currentModel : nil) ?? (defaults == nil ? catalog.defaultModel(for: target) : nil) ?? ""
    }

    private var supportsReasoning: Bool {
        context.session?.canSwitchReasoningNow
            ?? (providers.first { $0.id == target }?.supports("configuration.reasoning.switch") == true)
    }

    private var reasoningPending: Bool {
        guard let session = context.session else { return false }
        return backend.composerReasoningChanges[session.reasoningTarget(defaultModel: selectedID)] != nil
    }

    @ViewBuilder private var reasoning: some View {
        let id = selectedID
        let model = list.first { $0.id == id }
        let levels = model?.reasoningLevels ?? []
        let draft = context.session == nil
        let level = context.session.flatMap { backend.composerReasoningLevel($0, modelID: id) } ?? draftLevel
        let preset = SessionReasoningSelection.currentLevel(sessionLevel: nil,
            providerDefaultLevel: defaults == nil
                ? (id == catalog.defaultModel(for: target) ? catalog.defaultReasoning(for: target) : nil)
                : (id == downloaded?.currentModel ? downloaded?.currentReasoningLevel : nil),
            model: model)
        if loading {
            Text(L10n("Loading models")).font(.caption)
        } else if loadError == nil {
            if !supportsReasoning {
                let reason = context.session?.actions?.switchReasoning.reason
                Text(L10n(reasoningUnavailableMessage(reason))).font(.caption)
            } else if levels.isEmpty {
                Button(L10n("No reasoning options") + " · " + L10n("Reload models")) { reload += 1 }
                    .buttonStyle(.corptieLink).font(.caption)
            } else {
                ConversationReasoningSlider(L10n("Reasoning"), levels: levels, current: level, defaultLevel: preset,
                    label: { value in
                        let title = L10n(ComposerModelLabel.reasoningTitle(value))
                        return draft && value == preset ? L10n("Default") + " · " + title : title
                    }, select: { value in selectReasoning(value, modelID: id, defaultLevel: preset) })
                    .id(context.session?.reasoningTarget(defaultModel: id)
                        ?? .init(sessionID: "", provider: target, routingVersion: nil, modelID: id))
            }
        }
    }

    private func reasoningUnavailableMessage(_ reason: String?) -> String {
        switch reason {
        case "SESSION_NOT_READY": "Session is not ready. Try again shortly."
        case "SESSION_CONFIGURATION_LOCKED": "Session settings are locked. Reasoning cannot be changed."
        case "CAPABILITY_UNSUPPORTED": "This provider does not support changing reasoning."
        default: "Reasoning switching is not available for this session."
        }
    }

    private var draftLevel: String? {
        if case .draft(_, let binding, _, _) = context { return binding.wrappedValue }
        return nil
    }

    private func selectReasoning(_ value: String, modelID: String, defaultLevel: String) {
        // The slider only emits advertised levels. Discard edits for a model that was switched mid-drag.
        guard canAct(), current, !applying, !loading, supportsReasoning, modelID == selectedID else { return }
        if case .draft(_, let binding, _, _) = context {
            binding.wrappedValue = value == defaultLevel ? nil : value
            return
        }
        guard let session = context.session else { return }
        note = nil
        backend.selectComposerReasoning(value, session: session, modelID: modelID, catalog: catalog,
                                        canAct: canAct) { note = $0 }
    }

    private var fastMode: ComposerServiceTier? {
        let tiers = list.first { $0.id == selectedID }?.serviceTiers
        switch context {
        case .draft(_, _, let selection, _):
            guard providers.first(where: { $0.id == target })?.supports("configuration.serviceTier.switch") == true else { return nil }
            return ComposerServiceTier(tiers: tiers, current: selection.wrappedValue, available: true)
        case .session(let session):
            guard let action = session.actions?.switchServiceTier else { return nil }
            return ComposerServiceTier(tiers: tiers, current: session.external?.currentServiceTier,
                available: action.available, reason: action.reason)
        }
    }

    private func selectTier(_ tier: String) {
        guard current, canAct(), !applying, !reasoningPending, !loading,
              fastMode?.selection(enabled: ComposerServiceTier.isFast(tier)) == tier else { return }
        switch context {
        case .draft(_, _, let selection, _):
            selection.wrappedValue = tier
        case .session(let session):
            applying = true
            note = nil
            Task { @MainActor in
                defer { applying = false }
                do {
                    let result = try await backend.configureComposer(session: session, setting: .serviceTier(tier))
                    if result.external?.currentServiceTier != tier { note = L10n("Session configuration mismatch.") }
                } catch { note = error.localizedDescription }
            }
        }
    }

    var body: some View {
        ConversationModelPicker(search: $search, searchTitle: L10n("Search models"), refreshTitle: L10n("Reload models"),
            reasoningPending: reasoningPending, modelListID: target, restoringSelection: note != nil,
            refresh: { note = nil; reload += 1 }) {
                    if let defaults {
                        Button(defaults.resetTitle, action: defaults.reset)
                            .buttonStyle(.corptieLink).font(.caption).padding(6)
                    }
                    ForEach(providers) { provider in
                        Button {
                            browsed = provider.id
                            search = ""
                            note = nil
                        } label: {
                            HStack {
                                if let image = ProviderBrandIcon.menuImage(for: provider.id, providers: providers) {
                                    Image(nsImage: image).resizable().scaledToFit().frame(width: 16, height: 16)
                                }
                                Text(provider.displayName).lineLimit(1)
                                Spacer(minLength: 0)
                            }
                            .padding(6).contentShape(Rectangle())
                        }
                        .buttonStyle(.corptieRow(selected: target == provider.id))
                        .accessibilityAddTraits(target == provider.id ? .isSelected : [])
                        .disabled(!provider.isExecutionEnabled || (!provider.matches(context.provider) && context.session?.canSwitchProviderNow == false))
                    }
        } models: {
                        if case .draft = context {
                            Button(L10n("默认模型")) { apply(nil) }
                                .buttonStyle(.corptieLink)
                                .disabled(defaults != nil && providers.first(where: { $0.id == target })?.isExecutionEnabled != true)
                        } else if !current {
                            Button(L10n("Use this provider")) { apply(nil) }
                                .buttonStyle(.corptieLink)
                        }
                        ForEach(choices) { model in
                            let selected = current && model.id == activeModelID
                            ConversationModelRow(model.name, selected: selected,
                                highlighted: pendingModelID.map { $0 == model.id } ?? selected) { apply(model) }
                            .disabled(context.session != nil && (current ? context.session?.canSwitchModelNow != true :
                                providers.first(where: { $0.id == target })?.supports("configuration.model.switch") != true))
                        }
                        if choices.isEmpty {
                            if loadedID != target && loadError == nil { ProgressView().controlSize(.small) }
                            else if loadError == nil { Text(L10n("No matching models")).foregroundStyle(.secondary) }
                        }
        } options: {
                if current && (defaults == nil || !activeModelID.isEmpty) {
                    HStack(alignment: .bottom, spacing: 8) {
                        if let mode = fastMode {
                            ConversationFastModeToggle(mode: mode,
                                hint: mode.available ? L10n("Fast mode may use more quota or incur higher charges.")
                                    : L10n(mode.reason == "SESSION_BUSY" ? "Wait for this turn to finish before switching Fast mode."
                                        : "Session is not ready. Try again shortly."),
                                select: selectTier)
                                .disabled(loading || reasoningPending)
                        }
                        reasoning
                    }
                }
                if current, let session = context.session, session.executionTaskStatus == .running || session.executionTaskStatus == .blocked {
                    Text(L10n("Changes apply next turn."))
                        .font(.caption).foregroundStyle(.secondary)
                }
                if let message = note ?? loadError { Text(message).font(.caption).lineLimit(3).help(message).textSelection(.enabled) }
        }
        .frame(width: 363, height: 285)
        .disabled(applying || context.session?.external?.providerSwitchInFlight == true)
        .task(id: reload) {
            if defaults == nil && catalog.agentProviders.isEmpty {
                await catalog.loadProviders()
                if catalog.agentProviders.isEmpty { note = backend.lastError }
            }
        }
        .task(id: "\(target):\(context.session?.external?.routingVersion ?? 0):\(reload)") {
            let id = target
            loadError = nil
            loading = false
            if defaults != nil && providers.first(where: { $0.id == id })?.isExecutionEnabled != true {
                loadError = L10n("此 Provider 暂不可用，请选择其他 Provider。")
                return
            }
            if current && reload == 0 && !activeModels.isEmpty,
               !supportsReasoning || activeModels.first(where: { $0.id == selectedID })?.reasoningLevels?.isEmpty == false { return }
            if providers.first(where: { $0.id == id })?.supports("configuration.model.list") == false {
                loadedID = id
                downloaded = nil
                return
            }
            loading = true
            defer { if !Task.isCancelled { loading = false } }
            do {
                let response: CodexModelsResponse
                if let defaults { response = try await defaults.load(id) }
                else { response = try await catalog.fetchModels(for: id, forceRefresh: reload > 0) }
                guard !Task.isCancelled else { return }
                downloaded = response
                if defaults == nil && current && canAct() { catalog.acceptModels(response, for: id) }
                loadedID = id
            } catch {
                guard !Task.isCancelled else { return }
                loadError = catalog.modelLoadError(error, provider: id)
            }
        }
    }

    private func apply(_ model: CodexModel?) {
        guard canAct(), !applying, !reasoningPending else { return }
        let provider = target
        if case .draft(_, _, _, let select) = context {
            if let model { defaults?.onChoice(provider, model) }
            if defaults == nil, loadedID == provider, let downloaded { catalog.acceptModels(downloaded, for: provider) }
            select(provider, model?.id ?? "")
            return
        }
        guard let session = context.session else { return }
        let changesProvider = !current
        pendingModelID = model?.id
        applying = true
        note = nil
        Task { @MainActor in
            defer {
                pendingModelID = nil
                applying = false
            }
            var targetSession = session
            if changesProvider {
                switch await backend.switchComposerProvider(session: session, to: provider, selectingModel: model != nil) {
                case .failed: note = backend.lastError ?? L10n("Provider 切换失败"); return
                case .queued: note = L10n("Provider switch queued. Select the model after this reply."); return
                case .committed: break
                }
                guard let updated = backend.appState.session(session.id), updated.external?.provider == provider else { return }
                if let model, model.id == updated.external?.currentModel {
                    if ClientWorkspaceScope.isScoped(session.id) { backend.refreshWorkspaceUsageIfSelected(session.id) }
                    return
                }
                targetSession = updated
            }
            guard let model, changesProvider || model.id != activeModelID else { return }
            do {
                _ = try await backend.configureComposer(session: targetSession, setting: .model(model.id))
            } catch {
                if changesProvider && ClientWorkspaceScope.isScoped(session.id) { backend.refreshWorkspaceUsageIfSelected(session.id) }
                note = error.localizedDescription
            }
        }
    }
}
