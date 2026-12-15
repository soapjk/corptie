import SwiftUI
import CorptieClientCore
import CorptieConversation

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

/// Browsing is local to the open card. Only choosing a model changes the session.
struct ComposerProviderModelPicker: View {
    let context: ComposerModelPickerContext
    let activeModels: [CodexModel]
    let activeModelID: String
    @ObservedObject var catalog: ProviderCatalogStore
    let backend: BackendClient
    let canAct: () -> Bool
    @State private var browsed: String?
    @State private var search = ""
    @State private var downloaded: CodexModelsResponse?
    @State private var loadedID: String?
    @State private var reload = 0
    @State private var applying = false
    @State private var note: String?
    @State private var loadError: String?

    private var providers: [AgentProviderDescriptor] {
        catalog.agentProviders.filter { ($0.isExecutionEnabled && $0.supports("session.create")) || (context.session != nil && $0.matches(context.provider)) }
    }
    private var active: String {
        catalog.agentProviders.canonicalProviderId(for: context.provider) ?? context.provider ?? ""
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
        return (loadedID == target ? downloaded?.currentModel : nil) ?? catalog.defaultModel(for: target) ?? ""
    }

    private var supportsReasoning: Bool {
        context.session?.canSwitchReasoningNow
            ?? (providers.first { $0.id == target }?.supports("configuration.reasoning.switch") == true)
    }

    @ViewBuilder private var reasoning: some View {
        let model = list.first { $0.id == selectedID }
        let levels = SessionReasoningSelection.availableLevels(modelID: selectedID, models: list, supportsSwitch: supportsReasoning)
        let draft = context.session == nil
        let level = draft ? draftLevel : (context.session?.external?.currentReasoningLevel ?? model?.defaultReasoningLevel)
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
                ConversationReasoningSlider(L10n("Reasoning"), levels: levels, current: level, allowsDefault: draft,
                    label: { value in
                        if let value { return L10n(ComposerModelLabel.reasoningTitle(value)) }
                        if let preset = model?.defaultReasoningLevel {
                            return L10n("Default") + " · " + L10n(ComposerModelLabel.reasoningTitle(preset))
                        }
                        return L10n("Default")
                    }, select: selectReasoning)
                    .id(selectedID)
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

    private func selectReasoning(_ value: String?) {
        guard canAct(), current, !applying, !loading, supportsReasoning else { return }
        if let value, list.first(where: { $0.id == selectedID })?.reasoningLevels?.contains(value) != true { return }
        if case .draft(_, let binding, _, _) = context {
            binding.wrappedValue = value
            return
        }
        guard let value, let session = context.session, session.external?.currentReasoningLevel != value else { return }
        applying = true
        note = nil
        Task { @MainActor in
            defer { applying = false }
            do {
                let result = try await backend.configureComposer(session: session, setting: .reasoning(value))
                guard result.external?.currentReasoningLevel == value else {
                    note = L10n("The reasoning response did not match the current session.")
                    return
                }
            } catch { note = error.localizedDescription }
        }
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
        guard current, canAct(), !applying, !loading,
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
            refresh: { note = nil; reload += 1 }) {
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
                        .disabled(!provider.matches(context.provider) && context.session?.canSwitchProviderNow == false)
                    }
        } models: {
                        if case .draft = context {
                            Button(L10n("默认模型")) { apply(nil) }
                                .buttonStyle(.corptieLink)
                        } else if !current {
                            Button(L10n("Use this provider")) { apply(nil) }
                                .buttonStyle(.corptieLink)
                        }
                        ForEach(choices) { model in
                            ConversationModelRow(model.name, selected: current && model.id == activeModelID) { apply(model) }
                            .disabled(context.session != nil && (current ? context.session?.canSwitchModelNow != true :
                                providers.first(where: { $0.id == target })?.supports("configuration.model.switch") != true))
                        }
                        if choices.isEmpty {
                            if loadedID != target && loadError == nil { ProgressView().controlSize(.small) }
                            else if loadError == nil { Text(L10n("No matching models")).foregroundStyle(.secondary) }
                        }
        } options: {
                if current {
                    HStack(alignment: .bottom, spacing: 8) {
                        if let mode = fastMode {
                            ConversationFastModeToggle(mode: mode,
                                hint: mode.available ? L10n("Fast mode may use more quota or incur higher charges.")
                                    : L10n(mode.reason == "SESSION_BUSY" ? "Wait for this turn to finish before switching Fast mode."
                                        : "Session is not ready. Try again shortly."),
                                select: selectTier)
                                .disabled(loading)
                        }
                        reasoning
                    }
                }
                if current, let session = context.session, session.status == .running || session.status == .blocked {
                    Text(L10n("Model and reasoning changes apply next turn."))
                        .font(.caption).foregroundStyle(.secondary)
                }
                if let message = note ?? loadError { Text(message).font(.caption).lineLimit(3).help(message).textSelection(.enabled) }
        }
        .frame(width: 363, height: 285)
        .disabled(applying || context.session?.external?.providerSwitchInFlight == true)
        .task(id: reload) {
            if catalog.agentProviders.isEmpty {
                await catalog.loadProviders()
                if catalog.agentProviders.isEmpty { note = backend.lastError }
            }
        }
        .task(id: "\(target):\(reload)") {
            let id = target
            loadError = nil
            loading = false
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
                let response = try await catalog.fetchModels(for: id, forceRefresh: reload > 0)
                guard !Task.isCancelled else { return }
                downloaded = response
                if current && canAct() { catalog.acceptModels(response, for: id) }
                loadedID = id
            } catch {
                guard !Task.isCancelled else { return }
                loadError = catalog.workspace == nil ? error.localizedDescription
                    : ProjectAccessIssue(error)?.message ?? error.localizedDescription
            }
        }
    }

    private func apply(_ model: CodexModel?) {
        guard canAct(), !applying else { return }
        let provider = target
        if case .draft(_, _, _, let select) = context {
            if loadedID == provider, let downloaded { catalog.acceptModels(downloaded, for: provider) }
            select(provider, model?.id ?? "")
            return
        }
        guard let session = context.session else { return }
        let changesProvider = !current
        applying = true
        note = nil
        Task { @MainActor in
            defer { applying = false }
            if changesProvider {
                switch await backend.switchComposerProvider(session: session, to: provider) {
                case .failed: note = backend.lastError ?? L10n("Provider 切换失败"); return
                case .queued: note = L10n("Provider switch queued. Select the model after this reply."); return
                case .committed: break
                }
            }
            guard let model, changesProvider || model.id != activeModelID else { return }
            do {
                _ = try await backend.configureComposer(session: session, setting: .model(model.id))
            } catch { note = error.localizedDescription }
        }
    }
}
