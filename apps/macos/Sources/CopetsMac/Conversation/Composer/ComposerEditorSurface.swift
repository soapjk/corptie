import AppKit
import CorptieConversation
import CorptieClientCore
import SwiftUI
import Observation

/// Keep text measurement local to the input, including while the first
/// submission is pending. Both editors grow upward from the same toolbar.
struct GrowingComposerInput: View {
    var renderInputs: SessionPageRenderInputs?
    let input: (@escaping (CGFloat) -> Void) -> ComposerInputTextView
    @State private var height = ComposerInputLayout.minimumHeight

    var body: some View {
        let editor = input { next in
            guard renderInputs?.acceptsPresentationUpdates != false else { return }
            if abs(height - next) > 0.5 { height = next }
        }
        return editor
            .frame(height: max(44, height))
            .onChange(of: editor.controller.presentation.resetRevision) { _, _ in
                if editor.controller.draft.text.isEmpty { height = ComposerInputLayout.minimumHeight }
            }
    }
}

/// The editor leaf owns geometry and suggestion state. Cursor/height/query
/// changes cannot invalidate the sibling toolbar or the whole composer.
struct ComposerEditorSurface: View {
    let sessionId: String
    let editorController: ComposerEditorController
    let backendClient: BackendClient
    let renderInputs: SessionPageRenderInputs?
    let legacyMentionCatalogRevision: UInt64
    @Binding var hasSendableText: Bool
    @Binding var selectedMentions: [ConversationMention]
    let onPasteImages: (NSPasteboard) -> Bool
    var onDropAttachments: ((ComposerAttachmentInput) -> Void)? = nil
    let onSubmit: (ComposerDraftBuffer.Submission) -> Void

    @State private var mentions = ComposerMentionPresentation()
    @State private var abilities: [ComposerMentionCatalog.Ability] = []
    @State private var abilityRevision: UInt64 = 0
    private var mentionSearch: ComposerMentionSearch { mentions.search }

    private var acceptsPresentationUpdates: Bool { renderInputs?.acceptsPresentationUpdates ?? true }
    private var allowsActions: Bool {
        guard let renderInputs else { return true }
        return renderInputs.actionSession(generation: renderInputs.activity.generation) != nil
    }

    var body: some View {
        @Bindable var presentation = mentions
        return GrowingComposerInput(renderInputs: renderInputs) { updateHeight in
            ComposerInputTextView(
                controller: editorController,
                placeholder: L10n("Send an instruction"),
                font: WorkbenchTypography.nativeFont(for: .composerInput),
                textInsetHeight: ComposerShellMetrics.textInsetHeight,
                onSendableTextChange: { nextValue in
                    if acceptsPresentationUpdates, hasSendableText != nextValue { hasSendableText = nextValue }
                },
                onContentHeightChange: updateHeight,
                onPasteImages: onPasteImages,
                onDropAttachments: onDropAttachments,
                onMentionQueryChange: updateMentionQuery,
                onMentionAnchorChange: { if acceptsPresentationUpdates { mentions.anchorPoint = $0 } },
                onMentionCommand: handleMentionCommand,
                onSubmit: onSubmit
            )
        }
        .conversationCard(isPresented: $presentation.isPresented,
                 anchor: mentions.anchorPoint, above: true) {
            ComposerMentionMenu(search: mentionSearch, select: mentionSelection)
        }
        .task(id: mentionSearchRequest) {
            let request = mentionSearchRequest
            guard request.active, request.query != nil else { mentionSearch.invalidate(); return }
            if ClientWorkspaceScope.isScoped(sessionId) {
                let directory = backendClient.appState.deviceProjects
                guard let scope = try? directory.route(for: sessionId).workspaceScope else {
                    mentionSearch.invalidate()
                    return
                }
                await mentionSearch.search(request, sessionID: sessionId,
                    sessions: directory.sessions.values.filter { $0.id.hasPrefix(scope.key + ":") },
                    projects: directory.projects.values.filter { $0.workspaceId == scope.key },
                    draft: editorController.draft.text, abilities: abilities)
            } else {
                await mentionSearch.search(request, sessionID: sessionId,
                    sessions: (renderInputs?.mentionSessions ?? backendClient.appState.sessions)
                        .filter { !ClientWorkspaceScope.isScoped($0.id) },
                    projects: renderInputs?.projects ?? backendClient.appState.projects,
                    draft: editorController.draft.text, abilities: abilities)
            }
        }
        .task(id: "\(sessionId):\(mentions.query != nil && acceptsPresentationUpdates)") {
            guard mentions.query != nil, acceptsPresentationUpdates else { return }
            await loadMentionAbilities()
        }
        .onChange(of: acceptsPresentationUpdates) { _, active in
            if !active { dismissMentions() }
        }
        .onChange(of: editorController.presentation.resetRevision) { _, _ in
            dismissMentions()
        }
        .onDisappear { mentionSearch.invalidate() }
    }

    private var mentionSearchRequest: ComposerMentionSearch.Request {
        .init(query: mentions.query?.text,
              catalogRevision: renderInputs?.mentionCatalogRevision ?? legacyMentionCatalogRevision,
              draftRevision: mentions.draftRevision,
              selectedMentions: selectedMentions, active: acceptsPresentationUpdates, abilityRevision: abilityRevision)
    }

    private func loadMentionAbilities() async {
        do {
            let value = try await DesktopSessionSync.abilities(sessionId)
            let scope = ClientWorkspaceScope.parse(sessionId)?.scope
            try Task.checkCancellation()
            let next: [ComposerMentionCatalog.Ability] = value["abilities"].items.compactMap { item in
                guard item["available"].flag, let id = item["id"].text,
                      let kind = ComposerMentionSuggestion.Kind(rawValue: item["kind"].text ?? ""),
                      kind == .skill || kind == .mcp else { return nil }
                return .init(id: scope?.scopedID(id) ?? id, name: item["name"].text ?? id, kind: kind)
            }
            if next != abilities { abilities = next; abilityRevision &+= 1 }
        } catch is CancellationError {} catch {
            // Never offer stale installation identities when the registry cannot be read.
            if !abilities.isEmpty { abilities = []; abilityRevision &+= 1 }
        }
    }

    private func updateMentionQuery(_ query: ComposerMentionQuery?) {
        guard acceptsPresentationUpdates else { return }
        if query != nil, mentions.draftRevision != editorController.draft.revision {
            mentions.draftRevision = editorController.draft.revision
        }
        guard query != mentions.query else { return }
        if query?.text != mentions.query?.text {
            mentionSearch.selectedIndex = 0
        }
        mentions.query = query
    }

    private func handleMentionCommand(_ command: ComposerMentionCommand) -> Bool {
        guard allowsActions, mentions.query != nil else { return false }
        switch command {
        case .move(let delta):
            guard !mentionSearch.matches.isEmpty else { return false }
            mentionSearch.move(delta)
        case .select:
            guard let candidate = mentionSearch.candidate(at: mentionSearch.selectedIndex) else {
                mentions.query = nil
                return false
            }
            mentionSelection(candidate)
        case .dismiss:
            mentions.query = nil
        }
        return true
    }

    private var mentionSelection: ComposerMentionSelectionAction {
        .init(controller: editorController, presentation: mentions, renderInputs: renderInputs,
              hasSendableText: $hasSendableText, selectedMentions: $selectedMentions)
    }


    private func dismissMentions() {
        mentions.dismiss()
    }
}

/// Keyboard and pointer selection share a focused action. It reads the current
/// query and activity at invocation rather than retaining a transient editor View.
@MainActor
struct ComposerMentionSelectionAction {
    let controller: ComposerEditorController
    let presentation: ComposerMentionPresentation
    let renderInputs: SessionPageRenderInputs?
    @Binding var hasSendableText: Bool
    @Binding var selectedMentions: [ConversationMention]

    func callAsFunction(_ candidate: ComposerMentionCandidate) {
        if let page = renderInputs {
            guard page.actionSession(generation: page.activity.generation) != nil else { return }
        }
        guard controller.isPresentationEnabled, let query = presentation.query,
              controller.draft.revision == presentation.draftRevision,
              controller.replaceMentionQuery(query, with: candidate.mention.displayName) else { return }
        if !selectedMentions.contains(where: { $0.id == candidate.mention.id }) {
            selectedMentions.append(candidate.mention)
            controller.draft.mentions = selectedMentions
        }
        presentation.dismiss()
        hasSendableText = true
        controller.draft.focusRequested = true
        controller.focusIfRequested()
    }
}

/// A stable projection for the popover binding. Closing the menu cancels its
/// current search immediately; no closure-backed Binding is rebuilt per frame.
@MainActor @Observable
final class ComposerMentionPresentation {
    var query: ComposerMentionQuery?
    var draftRevision: UInt64 = 0
    var anchorPoint = ComposerMentionAnchorPolicy.fallback
    let search = ComposerMentionSearch()

    var isPresented: Bool {
        get { query != nil && search.isPresented }
        set { if !newValue { dismiss() } }
    }

    func dismiss() {
        query = nil
        search.invalidate()
    }
}
