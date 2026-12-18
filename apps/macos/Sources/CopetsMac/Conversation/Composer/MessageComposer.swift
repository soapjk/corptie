import AppKit
import Combine
import CorptieClientCore
import CorptieConversation
import Observation
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

struct ComposerMentionCandidate: Identifiable {
    let mention: ConversationMention
    let detail: String
    let symbol: String

    var id: String { mention.id }
}

enum ComposerMentionCommand {
    case move(Int)
    case select
    case dismiss
}

typealias ComposerMentionMenuMetrics = CorptieConversation.ComposerMentionMenuMetrics

enum ComposerMentionAnchorPolicy {
    static let fallback = UnitPoint(x: 0.05, y: 0)

    static func point(
        for characterRect: CGRect,
        in viewportBounds: CGRect,
        viewportIsFlipped: Bool
    ) -> UnitPoint {
        guard viewportBounds.width > 0, viewportBounds.height > 0 else { return fallback }
        let x = (characterRect.midX - viewportBounds.minX) / viewportBounds.width
        let characterTop = viewportIsFlipped ? characterRect.minY : characterRect.maxY
        let y = viewportIsFlipped
            ? (characterTop - viewportBounds.minY) / viewportBounds.height
            : (viewportBounds.maxY - characterTop) / viewportBounds.height
        return UnitPoint(
            x: min(max(x, 0), 1),
            y: min(max(y, 0), 1)
        )
    }
}

/// Existing windows keep their legacy observation boundary. Retained pages
/// instantiate the scoped surface directly, without these global publishers.
struct MessageComposer: View {
    @EnvironmentObject private var backendClient: BackendClient
    let sessionId: String
    let draftRepository: ComposerDraftRepository
    let modelCatalog: ProviderCatalogStore
    var allowsModelSwitch = true
    var compact = false
    var onSubmissionStarted: () -> Void = {}
    var onJumpToLatest: (() -> Void)? = nil
    var hasUnreadMessagesBelow = false
    var quickMessagePresentation: ComposerQuickMessagePresentation? = nil
    @State private var revision: UInt64 = 0
    @State private var mentionCatalogRevision: UInt64 = 0
    var body: some View {
        SessionMessageComposerSurface(sessionId: sessionId, draftRepository: draftRepository,
            modelCatalog: modelCatalog, backendClient: backendClient,
            allowsModelSwitch: allowsModelSwitch, compact: compact,
            onSubmissionStarted: onSubmissionStarted, onJumpToLatest: onJumpToLatest,
            hasUnreadMessagesBelow: hasUnreadMessagesBelow, quickMessagePresentation: quickMessagePresentation, legacyRevision: revision,
            legacyMentionCatalogRevision: mentionCatalogRevision)
        .onReceive(Publishers.MergeMany([
            backendClient.objectWillChange.map { false }.eraseToAnyPublisher(),
            backendClient.appState.objectWillChange.map { true }.eraseToAnyPublisher(),
            backendClient.archivedSessionController.$sessions.dropFirst().map { _ in false }.eraseToAnyPublisher(),
            LegacyComposerInvalidation.commandUpdates(backendClient.sessionCommandController)
        ])) { metadataChanged in
            revision &+= 1
            if metadataChanged { mentionCatalogRevision &+= 1 }
        }
    }
}

/// Only the legacy shell needs this signal. Model switching is observed inside
/// CodexModelMenu; Git/schedule/other command changes do not concern the editor.
@MainActor enum LegacyComposerInvalidation {
    static func commandUpdates(_ commands: SessionCommandController) -> AnyPublisher<Bool, Never> {
        commands.$isSendingMessage.removeDuplicates().dropFirst().map { _ in false }.eraseToAnyPublisher()
    }
}

struct SessionMessageComposerSurface: View {
    private let modelCatalog: ProviderCatalogStore
    private let backendClient: BackendClient
    let renderInputs: SessionPageRenderInputs?
    let legacyRevision: UInt64
    let legacyMentionCatalogRevision: UInt64
    private var acceptsPresentationUpdates: Bool { renderInputs?.acceptsPresentationUpdates ?? true }
    private var allowsActions: Bool {
        guard let renderInputs else { return true }
        return renderInputs.actionSession(generation: renderInputs.activity.generation) != nil
    }
    private var online: Bool { renderInputs?.online ?? backendClient.isOnline }
    private var sendingMessage: Bool { renderInputs?.sendingMessage ?? backendClient.isSendingMessage }
    let sessionId: String
    let draftRepository: ComposerDraftRepository
    let allowsModelSwitch: Bool
    let compact: Bool
    let onSubmissionStarted: () -> Void
    let onJumpToLatest: (() -> Void)?
    let hasUnreadMessagesBelow: Bool
    @State private var editorController: ComposerEditorController
    @State private var hasSendableText: Bool
    @State private var capacityPickerSessionID: String?
    @State private var stoppingCapacityWait = false
    @State private var capacityStopError: String?
    @State private var isShowingScheduleSheet = false
    @State private var scheduleSubmission: ComposerDraftBuffer.Submission?
    @State private var attachedImages: [ComposerDraftImage] = []
    @State private var imageImportState = ComposerImageImportState()
    @State private var screenshot = ComposerScreenshot()
    private var isImportingImages: Bool { imageImportState.busy }
    private var voiceDraft: ComposerVoiceDraft { editorController.draft.voiceDraft }
    private var attachmentCount: Int { attachedImages.count + voiceDraft.entries.count }
    private var canAddAttachment: Bool {
        !voiceDraft.busy && !isImportingImages && attachmentCount < ComposerShellMetrics.maximumAttachments
    }
    @State private var isShowingPhotoPicker = false
    @State private var selectedPhotoItems: [PhotosPickerItem] = []
    @State private var selectedMentions: [ConversationMention] = []
    /// Driven by the toolbar's own width with hysteresis so a live resize
    /// cannot flap between the two densities near the threshold.
    @State private var toolbarCompact = false
    let quickMessagePresentation: ComposerQuickMessagePresentation?
    init(
        sessionId: String,
        draftRepository: ComposerDraftRepository,
        modelCatalog: ProviderCatalogStore,
        backendClient: BackendClient,
        allowsModelSwitch: Bool = true,
        compact: Bool = false,
        onSubmissionStarted: @escaping () -> Void = {},
        onJumpToLatest: (() -> Void)? = nil, hasUnreadMessagesBelow: Bool = false,
        quickMessagePresentation: ComposerQuickMessagePresentation? = nil,
        renderInputs: SessionPageRenderInputs? = nil, legacyRevision: UInt64 = 0,
        legacyMentionCatalogRevision: UInt64 = 0
    ) {
        self.quickMessagePresentation = quickMessagePresentation
        self.sessionId = sessionId
        self.modelCatalog = modelCatalog
        self.backendClient = backendClient
        self.renderInputs = renderInputs; self.legacyRevision = legacyRevision
        self.legacyMentionCatalogRevision = legacyMentionCatalogRevision
        self.draftRepository = draftRepository
        self.allowsModelSwitch = allowsModelSwitch
        self.compact = compact
        self.onSubmissionStarted = onSubmissionStarted
        self.onJumpToLatest = onJumpToLatest
        self.hasUnreadMessagesBelow = hasUnreadMessagesBelow
        let draft = draftRepository.draft(for: sessionId)
        draft.sessionId = sessionId
        _attachedImages = State(initialValue: draft.images)
        _selectedMentions = State(initialValue: draft.mentions)
        _editorController = State(initialValue: renderInputs?.editorController(for: draftRepository) ?? ComposerEditorController(draft: draft))
        _hasSendableText = State(initialValue: draft.hasSendableText)
    }

    var body: some View {
        let _ = legacyRevision
        let _ = SessionSwitchTrace.shared.mark(.composerBody, sessionID: sessionId)
        return composerLayout
            .onChange(of: renderInputs?.activity.isActive) { _, _ in synchronizePresentation() }
    }

    private var composerLayout: some View {
        VStack(alignment: .leading, spacing: 4) {
            if let session, session.executionTaskStatus == .running,
               let activity = session.activityStatus, activity.hasPrefix("模型容量已满") {
                HStack {
                    Text(activity).font(.callout)
                    if session.executionTurn?.turnId != nil, allowsModelSwitch && session.canInterruptNow &&
                        (session.capabilities?.canSwitchModel == true || session.canSwitchModelNow) {
                        Button("停止等待并切换模型") {
                            guard allowsActions, !stoppingCapacityWait,
                                  let request = DesktopSessionSync.beginStop(session, surface: .sessionDetailComposerControl)
                            else { return }
                            stoppingCapacityWait = true
                            Task { @MainActor in
                                defer { stoppingCapacityWait = false }
                                do {
                                    try await DesktopSessionSync.client(for: session.id).stop(request)
                                    guard acceptsPresentationUpdates, allowsActions, backendClient.selectedSession?.id == session.id else { return }
                                    capacityPickerSessionID = session.id
                                } catch {
                                    ClientFailureDiagnostics.log(error, operation: "MessageComposer." + #function)
                                    if acceptsPresentationUpdates, backendClient.selectedSession?.id == session.id {
                                        capacityStopError = error.localizedDescription
                                    }
                                }
                            }
                        }
                        .buttonStyle(.corptieAction)
                        .disabled(!online || stoppingCapacityWait)
                    }
                }
            }
            if compact {
                compactEditorRow
                    .frame(maxWidth: CompactComposerLayout.maximumWidth)
            } else {
                SessionComposerLayout {
                    editorRow
                } toolbar: {
                    composerToolbar
                }
                .environment(\.composerRecordingGrid, voiceDraft.hasRecording)
                .frame(maxWidth: .infinity)
                .opacity(ComposerCreationTransition.shared.concealedSessionID == sessionId ? 0 : 1)
                .background(ComposerTransitionAnchor(sessionID: sessionId))
            }
            if isImportingImages {
                HStack(spacing: 6) {
                    ProgressView().controlSize(.small)
                    Text(L10n("正在添加图片…")).font(.caption).foregroundStyle(.secondary)
                }
            }
        }
        .onChange(of: imageImportState.errorMessage) { _, reason in
            if let reason {
                backendClient.reportConversationFailure(reason, sessionID: sessionId)
                imageImportState.dismissError()
            }
        }
        .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
        .onReceive(NotificationCenter.default.publisher(for: .consoleComposerFocusRequested).whilePresented(acceptsPresentationUpdates)) { notification in
            if acceptsPresentationUpdates, notification.object as? String == sessionId {
                editorController.synchronizeExternalDraft()
                attachedImages = editorController.draft.images
                editorController.focusIfRequested()
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .composerDraftRestored)) { notification in
            guard notification.object as? String == sessionId, acceptsPresentationUpdates else { return }
            selectedMentions = editorController.draft.mentions
            attachedImages = editorController.draft.images
            hasSendableText = editorController.draft.hasSendableText
            editorController.synchronizeExternalDraft()
        }
        .onChange(of: attachedImages) { _, images in
            if acceptsPresentationUpdates { editorController.draft.images = images }
        }
        .conversationCard(isPresented: Binding(get: { capacityPickerSessionID == sessionId },
                                              set: { if !$0 { capacityPickerSessionID = nil } }), surface: .solidWhite) {
            if let session, capacityPickerSessionID == session.id {
                ComposerProviderModelPicker(context: .session(session), activeModels: modelCatalog.models(for: session.external?.provider),
                    activeModelID: session.external?.currentModel ?? "", catalog: modelCatalog, backend: backendClient,
                    canAct: { allowsActions && backendClient.selectedSession?.id == session.id })
                    .disabled(session.executionTaskStatus == .running)
            }
        }
        .alert("停止等待失败", isPresented: Binding(get: { capacityStopError != nil }, set: { if !$0 { capacityStopError = nil } })) {
            Button(L10n("OK")) { capacityStopError = nil }
        } message: { Text(capacityStopError ?? "") }
        .onAppear { synchronizePresentation() }
        .onDisappear {
            screenshot.cancel()
            imageImportState.invalidate()
        }
        .photosPicker(
            isPresented: $isShowingPhotoPicker,
            selection: $selectedPhotoItems,
            maxSelectionCount: max(1, ComposerShellMetrics.maximumAttachments - attachmentCount),
            matching: .images,
            preferredItemEncoding: .current
        )
        .onChange(of: selectedPhotoItems) { _, items in importPhotoItems(items) }
        .onChange(of: selectedMentions) { _, mentions in
            if acceptsPresentationUpdates { editorController.draft.mentions = mentions }
        }
        .task(id: renderInputs?.activity.isActive) {
            guard !ClientWorkspaceScope.isScoped(sessionId), acceptsPresentationUpdates, allowsActions, allowsModelSwitch,
                  backendClient.selectedSession?.id == sessionId else { return }
            let provider = backendClient.selectedSession?.external?.provider ?? "codex-pty"
            if modelCatalog.codexModels.isEmpty || modelCatalog.loadedModelProvider != provider {
                await backendClient.loadModelsForSelectedSession()
            }
        }
        .sheet(isPresented: $isShowingScheduleSheet) {
            if let session {
                ScheduledTaskEditorSheet(
                    session: session,
                    initialMessage: scheduleSubmission?.text ?? "",
                    onSaved: clearScheduledSubmissionIfUnchanged
                )
                .environmentObject(backendClient)
            }
        }
    }

    private func synchronizePresentation() {
        if acceptsPresentationUpdates {
            attachedImages = editorController.draft.images
            selectedMentions = editorController.draft.mentions
            hasSendableText = editorController.draft.hasSendableText
            imageImportState.activate()
        } else {
            screenshot.cancel()
            imageImportState.invalidate()
            capacityPickerSessionID = nil
            isShowingPhotoPicker = false
            isShowingScheduleSheet = false
        }
    }

    private func didSendMessage() {
        if let renderInputs { renderInputs.didSendMessage() }
        else { quickMessagePresentation?.refreshRevision &+= 1 }
    }

    private func stopButton(compact: Bool) -> some View {
        let displayed = session
        return SessionComposerStopSurface(session: displayed, online: online, compact: compact, stopRequests: backendClient.stopRequests) {
            guard allowsActions, !viewsHistoricalThread else { return }
            let target = renderInputs?.actionSession(generation: renderInputs?.activity.generation ?? 0) ?? session
            guard let target, target.executionTurn?.turnId == displayed?.executionTurn?.turnId,
                  target.executionTaskStatus == .running, target.canInterruptNow else { return }
            backendClient.interrupt(session: target, surface: .sessionDetailComposerControl)
        }
    }

    private var editorRow: some View {
        VStack(alignment: .leading, spacing: 4) {
            if attachmentCount > 0 {
                ComposerAttachmentsSurface(images: attachedImages, voiceDraft: voiceDraft, onRemove: removeAttachedImage)
            }
            ComposerVoiceEditor(draft: voiceDraft) {
                ComposerEditorSurface(sessionId: sessionId, editorController: editorController,
                    backendClient: backendClient, renderInputs: renderInputs,
                    legacyMentionCatalogRevision: legacyMentionCatalogRevision, compact: compact,
                    hasSendableText: $hasSendableText, selectedMentions: $selectedMentions,
                    onPasteImages: importImagesFromPasteboard, onSubmit: send)
                    .frame(minWidth: 0, maxWidth: .infinity)
            }
            .padding(.leading, 10)
            .padding(.trailing, voiceDraft.hasRecording ? ComposerShellMetrics.toolbarInset : 10)
        }
        .onDrop(of: [UTType.fileURL.identifier, UTType.image.identifier], isTargeted: nil) { providers in
            importDroppedImages(providers)
        }
    }

    private var composerToolbar: some View {
        SessionComposerToolbar(compact: toolbarCompact) {
            if let session {
                if session.resolvedSessionKind == .worker, !session.isCoordinationShadow {
                    let ownerID = session.logicalSessionId ?? session.external?.logicalSessionId
                    ComposerSuperModeControl(ownerID: ownerID, enabled: session.superAgentEnabled ?? false,
                        compact: toolbarCompact, available: ownerID != nil && session.superAgentEnabled != nil
                            && online && allowsActions && !viewsHistoricalThread && session.archived != true,
                        isActive: renderInputs?.activity.isActive ?? true, localize: L10n) { value, ownerID in
                            if ClientWorkspaceScope.isScoped(ownerID) {
                                do {
                                    try await backendClient.setWorkspaceSuperMode(value, session: session)
                                    return nil
                                } catch { return error.localizedDescription }
                            }
                            let client = EntityAPIClient.shared
                            guard await client.setComposerSuperMode(value, logicalSessionID: ownerID) else {
                                return client.errorMessage ?? L10n("模式切换失败")
                            }
                            return nil
                        }
                        .id(ownerID)
                        .id(session.id)
                }
                SessionComposerPermissionControl(session: session, backend: backendClient,
                    enabled: allowsActions && !sendingMessage, compact: toolbarCompact)
            }
            if allowsModelSwitch && (canSwitchModel || session?.canSwitchProviderNow == true
                || session?.canSwitchReasoningNow == true || session?.actions?.switchServiceTier?.available == true) {
                ComposerModelSelectionSurface(modelCatalog: modelCatalog, backendClient: backendClient,
                    renderInputs: renderInputs, maximumWidth: modelMenuMaxWidth, session: session,
                    compact: toolbarCompact)
            }
        } usage: {
            moreMenu.disabled(voiceDraft.busy)
            ComposerUsageSurface(sessionID: sessionId, renderInputs: renderInputs, compact: toolbarCompact)
                .id(sessionId)
        } voice: {
            voiceButton
        } action: {
            ComposerActionSurface(canStop: showsStopControl) {
                stopButton(compact: false)
            } send: { sendButton }
        }
        .onChange(of: "\(session?.external?.provider ?? ""):\(session?.external?.currentModel ?? "")") { _, _ in
            guard !ClientWorkspaceScope.isScoped(sessionId), acceptsPresentationUpdates, backendClient.selectedSession?.id == sessionId else { return }
            backendClient.usageController.invalidateConfiguration()
            Task { await backendClient.usageController.loadUsage(for: sessionId) }
        }
        .onGeometryChange(for: Bool?.self) { geometry in
            ComposerToolbarDensity.compactPreference(for: geometry.size.width)
        } action: { preference in
            if let preference, preference != toolbarCompact { toolbarCompact = preference }
        }
    }

    private var viewsHistoricalThread: Bool {
        if let renderInputs { return renderInputs.historicalThreadID != nil }
        return backendClient.viewingHistoricalThreadId != nil
    }

    private var showsStopControl: Bool {
        !viewsHistoricalThread && session?.executionTaskStatus == .running && session?.canInterruptNow == true
    }

    private var compactEditorRow: some View {
        VStack(spacing: 0) {
            if attachmentCount > 0 {
                ComposerAttachmentsSurface(images: attachedImages, voiceDraft: voiceDraft, onRemove: removeAttachedImage)
            }
            HStack(alignment: .bottom, spacing: 2) {
                moreMenu.disabled(voiceDraft.busy).padding(.leading, 4)
                ComposerVoiceEditor(draft: voiceDraft) {
                    ComposerEditorSurface(sessionId: sessionId, editorController: editorController,
                        backendClient: backendClient, renderInputs: renderInputs,
                        legacyMentionCatalogRevision: legacyMentionCatalogRevision, compact: compact,
                        hasSendableText: $hasSendableText, selectedMentions: $selectedMentions,
                        onPasteImages: importImagesFromPasteboard, onSubmit: send)
                        .frame(minWidth: 0, maxWidth: .infinity)
                        .padding(.leading, 2)
                        .padding(.trailing, 2)
                        .layoutPriority(-1)
                }
                voiceButton
                sendButton.padding(.trailing, 4)
            }
        }
        .shortcutCardBackground(RoundedRectangle(cornerRadius: ComposerShellMetrics.cornerRadius, style: .continuous))
        .environment(\.colorScheme, .light)
        .environment(\.solidConversationChrome, true)
        .onDrop(of: [UTType.fileURL.identifier, UTType.image.identifier], isTargeted: nil) { providers in
            importDroppedImages(providers)
        }
    }

    private func voiceModel() async throws -> String? {
        guard let target = session, allowsActions else { throw CancellationError() }
        let owner = try DesktopSessionSync.owner(of: target)
        let api = ClientSessionAPI(transport: try await DesktopSessionSync.transport(for: target.id))
        let model = try await api.voiceInputModel(sessionId: owner)
        guard allowsActions, let current = session, current.id == target.id,
              current.external?.routingVersion == target.external?.routingVersion,
              try DesktopSessionSync.owner(of: current) == owner else { throw CancellationError() }
        return model
    }

    @ViewBuilder private var voiceButton: some View {
        if let target = session {
            ComposerVoiceControl(draft: voiceDraft, available: canSend && allowsActions && !sendingMessage
                && !isImportingImages && attachmentCount < ComposerShellMetrics.maximumAttachments, model: voiceModel)
                .id([sessionId, target.logicalSessionId ?? target.external?.logicalSessionId,
                     target.external?.provider, target.external?.currentModel, target.external?.routingVersion.map(String.init)])
        }
    }

    private var sendButton: ComposerSendControl {
        ComposerSendControl(disabled: !canSend || voiceDraft.busy, busy: sendingMessage || isImportingImages,
                            expandedHitArea: !compact, draftIsEmpty: !voiceDraft.busy && !hasSendableText && attachmentCount == 0,
                            sendLabel: Text(isImportingImages ? L10n("正在导入图片…") : L10n("Send instruction")),
                            queue: SessionTimelineRepository.shared.state(for: sessionId).messageQueue,
                            queueAPI: {
                                let transport = try await DesktopSessionSync.transport(for: sessionId)
                                guard allowsActions, canSend, !hasSendableText, !voiceDraft.busy, attachmentCount == 0,
                                      !DesktopSessionSync.stopPending(in: sessionId) else {
                                    throw CancellationError()
                                }
                                return ClientSessionAPI(transport: transport)
                            }, action: sendCurrentDraft)
    }

    private var moreMenu: some View {
        Menu {
            Button {
                guard allowsActions else { return }
                isShowingPhotoPicker = true
            } label: {
                Label(isImportingImages ? L10n("正在导入图片…") : L10n("从照片选择"),
                      systemImage: "photo.on.rectangle")
            }
            .disabled(!canAttachImages || !canAddAttachment)
            ComposerAttachmentMenuItems(chooseFiles: chooseAttachmentFiles, filesEnabled: canAttachImages || canSend,
                takeScreenshot: takeScreenshot,
                screenshotDisabledReason: canAttachImages ? nil : ComposerImagePasteboard.PasteError.unsupported.message)
                .disabled(!canAddAttachment || !allowsActions)
            Button {
                guard allowsActions else { return }
                scheduleSubmission = editorController.submission()
                isShowingScheduleSheet = true
            } label: {
                Label(L10n("创建定时消息"), systemImage: ScheduledSessionAccessibilityID.composerSymbol)
            }
            .accessibilityIdentifier(ScheduledSessionAccessibilityID.composerEntry)
            .disabled(attachmentCount > 0)
            .help(attachmentCount == 0 ? L10n("创建定时消息") : L10n("定时消息目前仅支持文字，附件会保留在当前草稿中。"))
        } label: {
            ComposerActionGlyph(systemName: "plus", tint: ComposerPalette.secondaryText,
                                weight: .semibold, showsSurface: false)
                .contentShape(Rectangle())
        }
        .corptieIconMenuStyle()
        .menuIndicator(.hidden)
        .frame(width: ComposerShellMetrics.actionHitEdge, height: ComposerShellMetrics.actionHitEdge)
        .fixedSize()
        .help(L10n("更多功能"))
        .accessibilityLabel(L10n("更多功能"))
        .accessibilityIdentifier("composer.more-actions")
    }

    private func sendCurrentDraft() {
        guard allowsActions else { return }
        guard let submission = editorController.submission(allowingImageOnly: true) else { return }
        send(submission)
    }

    private func clearScheduledSubmissionIfUnchanged() {
        guard allowsActions, let scheduleSubmission else { return }
        if editorController.clear(ifUnchangedSince: scheduleSubmission) {
            hasSendableText = false
        }
        self.scheduleSubmission = nil
    }

    private func send(_ submission: ComposerDraftBuffer.Submission) {
        guard let session,
              canSend,
              !isImportingImages,
              voiceDraft.canSubmit(text: submission.text, imageCount: attachedImages.count,
                  imageBytes: attachedImages.reduce(0) { $0 + ($1.local?.byteLength ?? 0) },
                  currentModel: session.external?.currentModel),
              !sendingMessage else {
            return
        }
        let submittedImages = attachedImages
        let submittedVoices = voiceDraft.entries
        let submittedMentions = selectedMentions.filter { submission.text.contains("@\($0.displayName)") }
        func clearSubmittedDraft() {
            voiceDraft.removeSubmitted(submittedVoices)
            guard editorController.draft.images == submittedImages, voiceDraft.isEmpty,
                  editorController.clear(ifUnchangedSince: submission) else { return }
            editorController.draft.images = []
            editorController.draft.mentions = []
            if acceptsPresentationUpdates {
                hasSendableText = false
                attachedImages = []
                selectedMentions = []
            }
        }
        let didStartSending = backendClient.sendMessage(submission.text, to: session,
            draftImages: submittedImages, voices: submittedVoices.map(\.clip),
            mentions: submittedMentions,
            onPersisted: {
                // Keep attachment files owned by the draft until the outbox has them.
                if !submittedImages.isEmpty || !submittedVoices.isEmpty { clearSubmittedDraft() }
            },
            onSuccess: {
                // The local timeline overlay retains previews until the
                // authoritative message replaces it.
                didSendMessage()
            },
            onFailure: {
            guard renderInputs?.acceptsScopeResults ?? true,
                  editorController.draft.images.isEmpty, editorController.draft.mentions.isEmpty, voiceDraft.isEmpty, !voiceDraft.busy,
                  editorController.restoreAfterFailedSubmission(submission) else { return }
            voiceDraft.restore(submittedVoices)
            editorController.draft.images = submittedImages
            editorController.draft.mentions = submittedMentions
            if acceptsPresentationUpdates {
                hasSendableText = editorController.draft.hasSendableText
                attachedImages = submittedImages
                selectedMentions = submittedMentions
            }
        })
        guard didStartSending else {
            return
        }
        if submittedImages.isEmpty && submittedVoices.isEmpty { clearSubmittedDraft() }
        onSubmissionStarted()
    }

    private var canSwitchModel: Bool {
        session?.actions?.switchModel.available
            ?? session?.capabilities?.canSwitchModel
            ?? (session?.agent == "Codex" ? true : false)
    }

    private var canAttachImages: Bool {
        session?.capabilities?.canSendImages == true
    }

    private func takeScreenshot() {
        guard allowsActions, canAttachImages, canAddAttachment else { return }
        let generation = renderInputs?.activity.generation
        screenshot.start { snapshot in
            guard acceptsPresentationUpdates, generation == renderInputs?.activity.generation else { return }
            startImageImport { snapshot }
        } onFailure: { message in
            imageImportState.showError(message)
        }
    }

    private func chooseAttachmentFiles() {
        guard allowsActions, canAddAttachment else { return }
        let panel = NSOpenPanel()
        panel.allowedContentTypes = (canAttachImages ? [UTType.image] : []) + (canSend ? [.audio] : [])
        panel.allowsMultipleSelection = true
        panel.canChooseDirectories = false
        guard panel.runModal() == .OK, allowsActions, canAddAttachment else { return }
        guard panel.urls.count + attachmentCount <= ComposerShellMetrics.maximumAttachments else {
            imageImportState.showError(L10n("最多添加 8 个附件。"))
            return
        }
        let sounds = panel.urls.filter(ComposerVoiceDraft.isAudio)
        let images = panel.urls.filter { !ComposerVoiceDraft.isAudio($0) }
        if !images.isEmpty {
            startImageImport { ComposerImagePasteboard.Snapshot(items: images.map { [.file($0)] }) }
        }
        voiceDraft.importFiles(sounds, imageCount: attachedImages.count + images.count, model: voiceModel)
    }

    private func importPhotoItems(_ items: [PhotosPickerItem]) {
        guard !items.isEmpty else { return }
        selectedPhotoItems = []
        startImageImport {
            var snapshot = ComposerImagePasteboard.Snapshot(items: [])
            var remainingBytes = ComposerImagePasteboard.maximumTotalBytes
            for item in items.prefix(9) {
                do {
                    try Task.checkCancellation()
                    guard let data = try await item.loadTransferable(type: Data.self),
                          data.count <= ComposerImagePasteboard.maximumBytes, data.count <= remainingBytes
                    else { snapshot.rejectedItems += 1; continue }
                    remainingBytes -= data.count
                    snapshot.items.append([.data(data)])
                } catch is CancellationError { throw CancellationError() }
                catch { snapshot.rejectedItems += 1 }
            }
            return snapshot
        }
    }

    private func importImagesFromPasteboard(_ pasteboard: NSPasteboard) -> Bool {
        guard let snapshot = ComposerImagePasteboard.capture(pasteboard) else { return false }
        startImageImport { snapshot }
        return true
    }

    private func importDroppedImages(_ providers: [NSItemProvider]) -> Bool {
        let candidates = Array(providers.filter {
            $0.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier)
                || $0.hasItemConformingToTypeIdentifier(UTType.image.identifier)
        }.prefix(9))
        guard !candidates.isEmpty else { return false }
        startImageImport {
            var snapshot = ComposerImagePasteboard.Snapshot(items: [])
            var remainingBytes = ComposerImagePasteboard.maximumTotalBytes
            for provider in candidates {
                try Task.checkCancellation()
                var representations: [ComposerImagePasteboard.Representation] = []
                if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
                    let url: URL? = await withCheckedContinuation { continuation in
                        provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { item, _ in
                            continuation.resume(returning: (item as? Data).flatMap { URL(dataRepresentation: $0, relativeTo: nil) }
                                ?? item as? URL)
                        }
                    }
                    if let url, url.isFileURL { representations.append(.file(url)) }
                }
                if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
                    let data: Data? = await withCheckedContinuation { continuation in
                        provider.loadDataRepresentation(forTypeIdentifier: UTType.image.identifier) { data, _ in
                            continuation.resume(returning: data)
                        }
                    }
                    if let data, data.count <= ComposerImagePasteboard.maximumBytes, data.count <= remainingBytes {
                        remainingBytes -= data.count
                        representations.append(.data(data))
                    }
                }
                if representations.isEmpty { snapshot.rejectedItems += 1 }
                else { snapshot.items.append(representations) }
            }
            return snapshot
        }
        return true
    }

    private func startImageImport(
        _ load: @escaping @MainActor () async throws -> ComposerImagePasteboard.Snapshot
    ) {
        guard allowsActions, !voiceDraft.busy else { return }
        guard canAttachImages else {
            imageImportState.showError(ComposerImagePasteboard.PasteError.unsupported.message)
            return
        }
        let capacity = max(0, ComposerShellMetrics.maximumAttachments - attachmentCount)
        guard capacity > 0 else {
            imageImportState.showError(ComposerImagePasteboard.PasteError.full.message)
            return
        }
        guard session != nil, let token = imageImportState.begin() else {
            imageImportState.showError(L10n("图片正在导入，请稍后再试。"))
            return
        }
        let draft = editorController.draft
        let generation = renderInputs?.activity.generation
        let acceptsImport = {
            guard acceptsPresentationUpdates else { return false }
            guard let generation, let renderInputs else { return true }
            return renderInputs.actionSession(generation: generation) != nil
        }
        imageImportState.task = Task { @MainActor in
            defer { imageImportState.finish(token) }
            do {
                let snapshot = try await load()
                try Task.checkCancellation()
                guard acceptsImport() else { return }
                let batch = await ComposerImagePreparation.shared.prepare(snapshot, capacity: capacity)
                defer { batch.cleanup() }
                var failures = batch.failed
                var firstImportError: String?
                for prepared in batch.images {
                    guard acceptsImport(), imageImportState.accepts(token), !Task.isCancelled else { return }
                    do {
                        let image = try await ComposerDraftImageStore.shared.importImage(at: prepared.url)
                        guard acceptsImport(), imageImportState.accepts(token), !Task.isCancelled,
                              editorController.draft === draft else {
                            try? await ComposerDraftImageStore.shared.remove(image)
                            return
                        }
                        if !attachedImages.contains(image) {
                            attachedImages.append(image)
                            draft.images = attachedImages
                        }
                    } catch is CancellationError { return }
                    catch {
                        failures += 1
                        if firstImportError == nil { firstImportError = error.localizedDescription }
                    }
                }
                guard acceptsImport(), imageImportState.accepts(token), !Task.isCancelled else { return }
                var messages: [String] = []
                if failures > 0 {
                    messages.append(ComposerImagePasteboard.PasteError.partial(failures).message)
                }
                if let firstImportError { messages.append(firstImportError) }
                if batch.truncated { messages.append(ComposerImagePasteboard.PasteError.truncated.message) }
                if !messages.isEmpty {
                    imageImportState.showError(messages.joined(separator: "\n"), token: token)
                }
            } catch is CancellationError { return }
            catch {
                ClientFailureDiagnostics.log(error, operation: "MessageComposer." + #function)
                imageImportState.showError(error.localizedDescription, token: token)
            }
        }
    }

    private func removeAttachedImage(_ image: ComposerDraftImage) {
        guard allowsActions else { return }
        attachedImages.removeAll { $0.id == image.id }
        editorController.draft.images = attachedImages
        Task { try? await ComposerDraftImageStore.shared.remove(image) }
    }

    private var session: TaskSession? {
        if let renderInputs { return renderInputs.session }
        return (backendClient.appState.session(sessionId)
            ?? backendClient.archivedSessions.first(where: { $0.id == sessionId })).map(SessionTimelineRepository.shared.state(for: sessionId).presenting)
    }

    private var canSend: Bool {
        ComposerSendPolicy.canSend(session: session, sessionId: sessionId,
            backendClient: backendClient, renderInputs: renderInputs)
    }

    private var modelMenuMaxWidth: CGFloat {
        176
    }
}

/// Observe only the derived menu budget, not every pixel of the composer.
/// Eight-point budgets preserve readable truncation without feeding continuous
/// window geometry back into the whole SwiftUI input surface.
enum ComposerModelWidthPolicy {
    static func maximumWidth(for composerWidth: CGFloat) -> CGFloat {
        guard composerWidth.isFinite, composerWidth > 0 else { return 176 }
        let available = min(ComposerShellMetrics.modelMenuMaxWidth(composerWidth: composerWidth, presentation: .regular),
            max(80, composerWidth - 124))
        return floor(available / 8) * 8
    }
}

enum ComposerInputLayout {
    // Shared with the iPad composer; the AppKit editor only reports content height.
    static let minimumHeight = ComposerShellMetrics.minimumInputHeight
    static let maximumHeight = ComposerShellMetrics.maximumInputHeight

    static func resolvedHeight(for contentHeight: CGFloat) -> CGFloat {
        ComposerShellMetrics.resolvedInputHeight(for: contentHeight)
    }

    static func resolvedHeight(text: String, measuredHeight: CGFloat) -> CGFloat {
        text.isEmpty ? minimumHeight : resolvedHeight(for: measuredHeight)
    }
}

enum CompactComposerLayout {
    static let maximumWidth: CGFloat = 460
    static let maximumInputHeight: CGFloat = 72
    static let textInsetHeight: CGFloat = 3

    static func resolvedInputHeight(_ measuredHeight: CGFloat) -> CGFloat {
        min(maximumInputHeight, max(ComposerInputLayout.minimumHeight, measuredHeight))
    }
}


@MainActor
enum ComposerSendPolicy {
    static func canSend(session: TaskSession?, sessionId: String, backendClient: BackendClient,
                        renderInputs: SessionPageRenderInputs?) -> Bool {
        let online = renderInputs?.online ?? backendClient.isOnline
        if let renderInputs, renderInputs.actionSession(generation: renderInputs.activity.generation) == nil { return false }
        guard online, let session, session.isReady else { return false }
        if let renderInputs {
            guard !renderInputs.verifyingBinding, renderInputs.historicalThreadID == nil else { return false }
        } else {
            guard !backendClient.bindingVerificationSessionIDs.contains(sessionId),
                  backendClient.selectedSession?.id != sessionId || backendClient.viewingHistoricalThreadId == nil else { return false }
        }
        return session.actions?.send.available ?? true
    }
}

/// Shared only by the editor and its floating actions; no geometry or transcript state.
@MainActor @Observable
final class ComposerQuickMessagePresentation {
    var refreshRevision = 0
}
