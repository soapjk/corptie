import AppKit
import CorptieClientCore
import CorptieConversation
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// Existing callers keep their catalog/command subscriptions here. A retained
/// page uses the value-only menu surface directly.
struct CodexModelMenu: View {
    @ObservedObject var modelCatalog: ProviderCatalogStore
    @EnvironmentObject private var backendClient: BackendClient
    @ObservedObject private var commandState = BackendClient.shared.sessionCommandController
    let maxWidth: CGFloat
    let session: TaskSession?
    var activity: ConversationDetailPresentationActivity? = nil
    var compact: Bool = false
    var body: some View {
        SessionModelMenuSurface(models: modelCatalog.models(for: session?.external?.provider),
            defaultModelID: modelCatalog.defaultModel(for: session?.external?.provider),
            defaultReasoningLevel: modelCatalog.defaultReasoning(for: session?.external?.provider),
            loadingModels: modelCatalog.isLoadingCodexModels, switchingModel: commandState.isSwitchingModel,
            switchingReasoning: commandState.isSwitchingReasoning, backendClient: backendClient,
            maxWidth: maxWidth, session: session, activity: activity, compact: compact)
    }
}

struct ComposerModelPickerButton<Picker: View>: View {
    let currentProvider: String
    let providers: [AgentProviderDescriptor]
    let currentModelLabel: String
    var reasoning: String = ""
    let serviceTier: String?
    var busy = false
    let maxWidth: CGFloat
    var compact = false
    var reasoningLabels: [String] = []
    var step: ((Int) -> Void)? = nil
    @ViewBuilder let picker: () -> Picker
    private var button: ConversationModelButton<Picker> {
        let logo = ProviderBrandIcon.image(for: currentProvider, providers: providers).map { Image(nsImage: $0) }
        return ConversationModelButton(logo: logo, model: currentModelLabel, reasoning: reasoning, serviceTier: serviceTier,
                                       busy: busy, maxWidth: maxWidth, compact: compact,
                                       reasoningLabels: reasoningLabels, step: step, picker: picker)
    }

    var body: some View { button }
    func trigger(highlighted: Bool) -> some View { button.trigger(highlighted: highlighted) }
}

struct SessionModelMenuSurface: View {
    let models: [CodexModel]
    let defaultModelID: String?
    let defaultReasoningLevel: String?
    let loadingModels: Bool
    let switchingModel: Bool
    let switchingReasoning: Bool
    let backendClient: BackendClient
    let maxWidth: CGFloat
    let session: TaskSession?
    var activity: ConversationDetailPresentationActivity? = nil
    var renderInputs: SessionPageRenderInputs? = nil
    var compact: Bool = false
    @State private var fetchingLevels = false
    private var canAct: Bool {
        if let renderInputs { return renderInputs.actionSession(generation: renderInputs.activity.generation) != nil }
        return (activity?.allows(generation: activity?.generation ?? 0) ?? true)
            && session?.id != nil && backendClient.sessionSelectionController.selectedSessionID == session?.id
            && backendClient.selectedSession?.external?.provider == session?.external?.provider
    }

    var body: some View {
        let _ = SessionSwitchTrace.shared.mark(.modelMenuBody, sessionID: session?.id ?? "")
        let levels: [String] = currentModel?.reasoningLevels ?? []
        let labels: [String] = levels.map { reasoningLabel($0) }
        let providers = renderInputs?.providers ?? backendClient.modelCatalog.agentProviders
        ComposerModelPickerButton(currentProvider: currentProvider, providers: providers,
            currentModelLabel: currentModelLabel, reasoning: reasoningLabel(currentReasoningLevel),
            serviceTier: session?.external?.currentServiceTier, busy: switchingModel || switchingReasoning || loadingModels,
            maxWidth: maxWidth, compact: compact, reasoningLabels: labels,
            step: wheelAction, picker: { modelPicker })
        .accessibilityLabel(currentModelHelp)
        .accessibilityValue(ComposerServiceTier.isFast(session?.external?.currentServiceTier) ? L10n("Fast") : "")
        .accessibilityIdentifier("composer-provider-model-picker")
        .disabled(session?.canSwitchProviderNow != true && session?.actions?.switchServiceTier?.available != true && !SessionConfigurationMenuAvailability.isEnabled(
            canSwitchModel: supportsModelSwitch,
            canSwitchReasoning: supportsReasoningSwitch,
            isSwitchingModel: switchingModel,
            isSwitchingReasoning: switchingReasoning
        ))
        .help(currentModelHelp)
    }

    @ViewBuilder private var modelPicker: some View {
        if let session {
            ComposerProviderModelPicker(context: .session(session), activeModels: models, activeModelID: currentModelId,
                catalog: renderInputs?.catalog ?? backendClient.modelCatalog, backend: backendClient, canAct: { canAct && !switchingModel && !switchingReasoning })
            .id(session.id)
            .disabled(switchingModel || switchingReasoning)
        }
    }

    private var wheelAction: ((Int) -> Void)? {
        guard supportsReasoningSwitch, !switchingModel, !switchingReasoning,
              (currentModel?.reasoningLevels?.count ?? 0) > 1 || models.isEmpty,
              session?.external?.providerSwitchInFlight != true else { return nil }
        return { direction in wheel(direction) }
    }

    func wheel(_ direction: Int) {
        guard canAct, backendClient.isOnline, !switchingModel, !switchingReasoning,
              let session, session.canSwitchReasoningNow, session.external?.providerSwitchInFlight != true,
              session.archived != true else { return }
        let catalog = renderInputs?.catalog ?? backendClient.modelCatalog
        let provider = catalog.agentProviders.canonicalProviderId(for: currentProvider) ?? currentProvider
        func apply() {
            let id = session.external?.currentModel ?? catalog.defaultModel(for: provider) ?? ""
            guard let model = catalog.models(for: provider).first(where: { $0.id == id }) else { return }
            // Resolve each tick against the pending value, even between two SwiftUI renders.
            let level = SessionReasoningSelection.currentLevel(
                sessionLevel: backendClient.composerReasoningLevel(session, modelID: id),
                providerDefaultLevel: id == catalog.defaultModel(for: provider) ? catalog.defaultReasoning(for: provider) : nil,
                model: model)
            let steps = ReasoningSliderSteps(levels: model.reasoningLevels ?? [], current: level)
            guard let next = steps.stepped(by: direction) else { return }
            backendClient.selectComposerReasoning(next, session: session, modelID: id, catalog: catalog,
                canAct: { canAct && backendClient.isOnline }) { backendClient.lastError = $0 }
        }
        if !catalog.models(for: provider).isEmpty { apply(); return }
        // A remote workspace may not have opened the picker yet.
        guard !fetchingLevels else { return }
        fetchingLevels = true
        Task { @MainActor in
            defer { fetchingLevels = false }
            do {
                let response = try await catalog.fetchModels(for: provider, forceRefresh: false)
                guard canAct, backendClient.isOnline, let live = backendClient.appState.session(session.id),
                      live.reasoningTarget(defaultModel: currentModelId) == session.reasoningTarget(defaultModel: currentModelId),
                      live.canSwitchReasoningNow else { return }
                catalog.acceptModels(response, for: provider)
                apply()
            } catch {
                if canAct { backendClient.lastError = catalog.modelLoadError(error, provider: provider) }
            }
        }
    }

    private var currentModelId: String {
        session?.external?.currentModel
            ?? defaultModelID
            ?? ""
    }

    private var currentModelLabel: String {
        guard !currentModelId.isEmpty else {
            return L10n("Model")
        }
        return models.first(where: { $0.id == currentModelId })?.name ?? currentModelId
    }

    private var currentModelHelp: String {
        if session?.canSwitchProviderNow == true { return L10n("Choose provider and model") }
        let action = supportsReasoningSwitch ? L10n("Switch model or reasoning") : L10n("Switch model")
        guard !currentModelId.isEmpty else {
            return action
        }
        return L10nFormat("%@: %@", action, currentModelLabel)
    }

    private var currentModel: CodexModel? {
        models.first(where: { $0.id == currentModelId })
    }

    private var currentReasoningLevel: String {
        let level = session.flatMap { session in
            activity?.isActive == false ? session.external?.currentReasoningLevel
                : backendClient.composerReasoningLevel(session, modelID: currentModelId)
        }
        return SessionReasoningSelection.currentLevel(
            sessionLevel: level,
            providerDefaultLevel: currentModelId == defaultModelID ? defaultReasoningLevel : nil,
            model: currentModel
        )
    }

    private var supportsReasoningSwitch: Bool {
        session?.actions?.switchReasoning.available
            ?? session?.capabilities?.canSwitchReasoning
            ?? false
    }

    private var supportsModelSwitch: Bool {
        session?.actions?.switchModel.available
            ?? session?.capabilities?.canSwitchModel
            ?? false
    }

    private var currentProvider: String {
        session?.external?.provider ?? "codex-pty"
    }

    private func reasoningLabel(_ value: String) -> String {
        switch value.lowercased() {
        case "low": L10n("Low")
        case "medium": L10n("Medium")
        case "high": L10n("High")
        case "xhigh": L10n("Extra High")
        default: value
        }
    }


}

enum SessionReasoningSelection {
    static func availableLevels(
        modelID: String,
        models: [CodexModel],
        supportsSwitch: Bool
    ) -> [String] {
        guard supportsSwitch else { return [] }
        return models.first(where: { $0.id == modelID })?.reasoningLevels ?? []
    }

    static func currentLevel(
        sessionLevel: String?,
        providerDefaultLevel: String?,
        model: CodexModel?
    ) -> String {
        sessionLevel ?? model?.defaultReasoningLevel ?? providerDefaultLevel ?? ""
    }
}

enum SessionConfigurationMenuAvailability {
    static func isEnabled(
        canSwitchModel: Bool,
        canSwitchReasoning: Bool,
        isSwitchingModel: Bool,
        isSwitchingReasoning: Bool
    ) -> Bool {
        ComposerModelLabel.menuEnabled(
            canSwitchModel: canSwitchModel,
            canSwitchReasoning: canSwitchReasoning,
            isSwitchingModel: isSwitchingModel,
            isSwitchingReasoning: isSwitchingReasoning
        )
    }
}

enum ModelMenuLabel {
    static let maximumCharacterCount = ComposerModelLabel.maximumCharacterCount

    static func compact(_ value: String) -> String {
        ComposerModelLabel.compact(value)
    }
}

struct ComposerMentionMenu: View {
    let search: ComposerMentionSearch
    let select: ComposerMentionSelectionAction

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(L10n("Mention a Project or Session"))
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(CorptiePalette.secondaryText)
                .padding(.horizontal, 10)
                .padding(.top, 8)

            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(spacing: 2) {
                        ForEach(search.matches) { match in
                            ComposerMentionResultRow(search: search, match: match, select: select)
                                .id(match.id)
                        }
                        if search.isLoading { ProgressView().controlSize(.small).padding(8) }
                    }
                    .padding(.horizontal, 4)
                    .padding(.bottom, 4)
                }
                .onChange(of: search.selectedIndex) { _, index in
                    guard search.matches.indices.contains(index) else { return }
                    proxy.scrollTo(search.matches[index].id, anchor: .center)
                }
            }
        }
        .frame(width: ComposerMentionMenuMetrics.width,
               height: ComposerMentionMenuMetrics.height(candidateCount: search.matches.count))
        .accessibilityElement(children: .contain)
        .accessibilityLabel(L10n("Mention suggestions"))
    }
}

/// Lookup and presentation happen behind the lazy row boundary, not while
/// SwiftUI enumerates all result identifiers to establish list identity.
private struct ComposerMentionResultRow: View {
    let search: ComposerMentionSearch
    let match: CorptieConversation.ComposerMentionCatalog.Index.Match
    let select: ComposerMentionSelectionAction

    var body: some View {
        ZStack(alignment: .leading) {
        if let candidate = search.candidate(for: match) {
            Button { select(candidate) } label: {
                                HStack(spacing: 8) {
                                    Image(systemName: candidate.symbol)
                                        .frame(width: 18)
                                        .foregroundStyle(CorptiePalette.softBlue)
                                    VStack(alignment: .leading, spacing: 1) {
                                        Text(candidate.mention.displayName)
                                            .font(.system(size: 12, weight: .medium))
                                            .lineLimit(1)
                                        Text(candidate.detail)
                                            .font(.system(size: 10))
                                            .foregroundStyle(CorptiePalette.secondaryText)
                                    }
                                    Spacer(minLength: 0)
                                }
                                .padding(.horizontal, 8)
                                .padding(.leading, candidate.mention.targetType == .session ? 12 : 0)
                                .frame(height: 38)
                                .background(
                                    isSelected ? CorptiePalette.softBlue.opacity(0.12) : Color.clear,
                                    in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                                )
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.corptieContainer)
                            .accessibilityLabel("\(candidate.mention.displayName), \(candidate.detail)")
                            .accessibilityAddTraits(isSelected ? .isSelected : [])
        }
        }
    }

    private var isSelected: Bool {
        search.matches.indices.contains(search.selectedIndex)
            && search.matches[search.selectedIndex].id == match.id
    }
}
