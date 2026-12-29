import SwiftUI
import UIKit
import CorptieClientCore
import CorptieConversation

struct PadConversationShortcuts: View {
    let connection: PadConnection
    @Bindable var workspace: PadWorkspace
    let sessionID: String
    let openScheduledTask: ((ClientControlItem) -> Void)?
    @Environment(\.scenePhase) private var scenePhase
    let quickMessageDragScope: String
    let quickMessageSingleTap: () -> Void
    let sendQuickMessage: (String) -> Void
    @State private var quickMessages = ClientQuickMessage.defaults
    @State private var quickMessageScope = ""

    private var quickMessageWorkerSessionID: String? { workspace.sessionsByID[sessionID]?.workerSessionId }
    private var recommendationScope: String {
        ClientQuickMessageCache.scope(host: connection.serverID, workerSessionID: quickMessageWorkerSessionID, sessionID: sessionID)
    }
    private var recommendationRefreshKey: String {
        "\(recommendationScope):\(sessionID):\(workspace.quickMessageCache.revision(for: recommendationScope, host: connection.serverID)):\(connection.connected):\(scenePhase == .active)"
    }

    var body: some View {
        shortcutBar
        .task(id: recommendationRefreshKey) {
            let workerSessionID = quickMessageWorkerSessionID
            let scope = ClientQuickMessageCache.scope(host: connection.serverID,
                workerSessionID: workerSessionID, sessionID: sessionID)
            if quickMessageScope != scope {
                quickMessages = workspace.quickMessageCache.items(for: scope)
                quickMessageScope = scope
            }
            guard connection.connected, scenePhase == .active else { return }
            do {
                try await Task.sleep(for: .milliseconds(600))
                let api = ClientSessionAPI(transport: try await connection.transport())
                let routedID = workspace.capabilities?.sessionId ?? sessionID
                let result = try await workspace.quickMessageCache.readRefreshing(scope: scope) {
                    try await api.quickMessages(sessionId: routedID)
                }
                guard !Task.isCancelled, quickMessageScope == scope,
                      workerSessionID == nil || result.workerSessionId == workerSessionID else { return }
                let resolvedScope = ClientQuickMessageCache.scope(host: connection.serverID,
                    workerSessionID: result.workerSessionId, sessionID: sessionID)
                let items = workspace.quickMessageCache.remember(result.items, for: resolvedScope)
                if resolvedScope != scope { workspace.quickMessageCache.remember(items, for: scope) }
                if quickMessages != items { quickMessages = items }
            } catch {
                ClientQuickMessageDiagnostics.failure(error)
            }
        }
    }

    private var childProgress: ConversationChildProgress? {
        guard workspace.selection == sessionID else { return nil }
        let owner = workspace.detailSession(sessionID)?.logicalSessionId ?? sessionID
        return ConversationChildProgress(activeBatches: workspace.activeDelegations, owner: owner, api: {
            ClientDetailAPI(transport: try await connection.transport(), route: .pairedDevice)
        }, openArtifact: { connection.openResource($0) }, openSession: { id in
            if let target = workspace.detailSession(id) { workspace.selection = target.id }
        })
    }

    private var errorList: ConversationErrorList {
        let server = connection.serverID
        let device = connection.deviceID
        return ConversationErrorList(records: workspace.selection == sessionID ? workspace.conversationErrors : [],
                                     host: server, device: device ?? "", sessionID: sessionID,
                                     connected: connection.connected) {
            guard workspace.selection == sessionID, connection.serverID == server,
                  connection.deviceID == device else { throw CancellationError() }
            return ClientDetailAPI(transport: try await connection.transport(), route: .pairedDevice)
        }
    }

    private var shortcutBar: some View {
        let plan = workspace.pinnedChecklist
        let session = workspace.detailSession(sessionID)
        let scheduledTaskCount = openScheduledTask == nil ? 0 : session?.activeScheduledTaskCount ?? 0
        let parent = quickMessageWorkerSessionID.flatMap { workspace.shortcutTaskByID[$0] }
        let requests = session?.runningRequestShadowCount ?? 0
        let children = parent.flatMap { workspace.shortcutChildren[$0.id] } ?? []
        return ConversationShortcutBar(checklistBadge: plan.map { "\($0.completedCount ?? 0)/\($0.steps.count)" },
            childCount: max(parent?.hierarchy?.childCount ?? 0, children.count) + requests,
            runningChildren: requests > 0 || (parent?.hierarchy?.runningChildCount ?? 0) > 0,
            noticeCount: workspace.conversationNotice.isEmpty || workspace.noticeError != nil ? 0 : 1, showsQuickMessages: true,
            scheduledTaskCount: scheduledTaskCount,
            messageQueue: ConversationMessageQueue(state: workspace.messageQueue,
                enabled: connection.connected && workspace.capabilities?.messageQueue != false) {
                guard workspace.selection == sessionID else { throw CancellationError() }
                return ClientSessionAPI(transport: try await connection.transport())
            }, childProgress: childProgress, errors: errorList) { panel in
            panel.messages(items: quickMessages,
                enabled: workspace.sendControlEnabled(connection, sessionID: sessionID)
                    && workspace.importingImagesForSession != sessionID,
                interaction: .touch(scope: quickMessageDragScope, hint: quickMessageSingleTap), send: sendQuickMessage)
        } panel: { tool, close in
            switch tool {
            case .quick, .queue, .errors: EmptyView()
            case .checklist:
                if let plan, plan.isExecutionChecklist {
                    ScrollView {
                        TaskExecutionChecklist(plan: plan, columns: 1,
                            canEdit: connection.connected && plan.continuation != nil && workspace.canEditChecklist(plan, in: sessionID),
                            openAssignment: workspace.openChecklistAssignment) { command in
                            guard workspace.canEditChecklist(plan, in: sessionID) else { throw ClientConnectionError.invalidResponse }
                            _ = try await ClientExecutionChecklistAPI(transport: try await connection.transport(),
                                route: .pairedDevice).update(logicalSessionID: plan.logicalSessionId, command: command)
                        }
                    }.frame(maxHeight: 260).fixedSize(horizontal: false, vertical: true)
                }
            case .children:
                if requests > 0 {
                    ConversationRequestShadows(parent: session?.logicalSessionId ?? sessionID, count: requests) {
                        guard workspace.selection == sessionID else { throw CancellationError() }
                        return try await connection.transport()
                    }.id(sessionID)
                }
                if let parent, !children.isEmpty || (parent.hierarchy?.childCount ?? 0) > 0 {
                    ScrollView {
                        LazyVStack(alignment: .leading) {
                            ForEach(children, id: \.id) { child in
                                let target = workspace.sessionIDByWorkerSessionID[child.id] ?? child.logicalSessionId
                                Button(child.title) {
                                    if let target { close(); workspace.selection = target }
                                }.buttonStyle(.corptieActionRow).disabled(target == nil)
                            }
                            ForEach(parent.hierarchy?.pendingChildren ?? []) { child in
                                Text(child.title + " · " + child.activity.title).foregroundStyle(.secondary)
                            }
                            if let error = workspace.taskChildrenErrors[parent.id] {
                                Text(error)
                                Button("重试加载子任务") {
                                    Task { await workspace.loadTaskChildren(parent, connection: connection,
                                        more: workspace.taskChildrenCursors[parent.id] != nil, force: true) }
                                }.buttonStyle(.corptieActionRow)
                            } else if workspace.taskChildrenCursors[parent.id] != nil {
                                Button("加载更多") { Task { await workspace.loadTaskChildren(parent, connection: connection, more: true) } }
                                    .buttonStyle(.corptieActionRow)
                            }
                        }
                    }.frame(maxHeight: 260).fixedSize(horizontal: false, vertical: true)
                    .task(id: parent.id) { await workspace.loadTaskChildren(parent, connection: connection) }
                }
            case .schedules:
                if connection.supportsAutomationList {
                    ConversationScheduledTasks(logicalSessionID: session?.logicalSessionId ?? sessionID,
                        count: scheduledTaskCount, connected: connection.connected, api: {
                            guard workspace.selection == sessionID else { throw CancellationError() }
                            return ClientControlAPI(transport: try await connection.transport())
                        }) { task in
                            guard workspace.selection == sessionID else { return }
                            close()
                            openScheduledTask?(task)
                        }
                } else {
                    Text("请在目标 Mac 上查看计划任务。").foregroundStyle(.secondary)
                }
            case .notices:
                Text(workspace.conversationNotice).accessibilityIdentifier("conversation-notice")
            }
        }.id([connection.serverID, connection.deviceID ?? "", sessionID])
    }

}

private struct PadComposerSuperMode: View {
    let connection: PadConnection
    let workspace: PadWorkspace
    let sessionID: String
    let compact: Bool
    @Environment(PadEntityCommandState.self) private var commands: PadEntityCommandState?
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        if let session = workspace.detailSession(sessionID), session.sessionKind == "worker",
           session.sessionPurpose != .coordinationShadow {
            let mode = commands.flatMap {
                PadSuperMode.setting(connection: connection, workspace: workspace, commands: $0, sessionID: sessionID)
            }
            ComposerSuperModeControl(ownerID: mode?.ownerID, enabled: mode?.enabled ?? false,
                compact: compact, available: mode?.available == true, isActive: scenePhase == .active) { enabled, owner in
                    guard let mode else { return PadL10n("会话模式尚未同步") }
                    return await mode.setMode(enabled, owner)
                }
                .id(mode?.ownerID)
                .id(session.id)
        }
    }
}

private struct PadComposerPermissions: View {
    let connection: PadConnection
    let workspace: PadWorkspace
    let sessionID: String
    let compact: Bool

    private var selection: ComposerPermissionChoice? {
        if let choice = workspace.capabilities?.permissionChoice { return choice }
        guard let row = workspace.detailSession(sessionID), let sandbox = row.sandbox,
              let approval = row.approvalPolicy else { return nil }
        return .init(sandbox: sandbox, approval: approval)
    }

    var body: some View {
        let reason = !connection.canWriteWorkspace ? PadL10n("恢复连接后可更改权限")
            : workspace.permissionTarget(for: sessionID) == nil ? PadL10n("正在读取会话权限") : nil
        let state = SessionExecutionState(executionStatus: workspace.syncExecutionStatus ?? workspace.detailSession(sessionID)?.executionStatus)
        ComposerPermissionMenu(selection: selection, disabled: workspace.savingPermissions, compact: compact,
            unavailableReason: reason,
            note: state == .running || state == .blocked ? PadL10n("下轮生效，当前审批仍需单独确认") : nil) { choice in
            Task { await workspace.changePermissions(choice, sessionID: sessionID, connection: connection) }
        }
        .accessibilityIdentifier("conversation-composer-permissions")
    }
}

struct PadComposer: View {
    let connection: PadConnection
    @Bindable var workspace: PadWorkspace
    let sessionID: String
    let scheduleMessage: () -> Void
    let canStop: Bool
    let stop: () -> Void
    @State private var editor = PadComposerEditor()
    @State private var inputHeight = ComposerShellMetrics.minimumInputHeight
    @State private var composerWidth: CGFloat = 0
    @State private var toolbarCompact = true
    @State private var mentionQuery: ComposerMentionQuery?
    @State private var mentionSelectionIndex = 0
    @State private var mentionAbilities: [ComposerMentionCatalog.Ability] = []
    @State private var importer = PadComposerAttachmentImporter()
    @Environment(\.padKeyboardViewport) private var keyboardViewport
    @Environment(\.scenePhase) private var scenePhase
    private var isPhone: Bool { UIDevice.current.userInterfaceIdiom == .phone }
    private var draft: Binding<String> {
        Binding(get: { workspace.drafts[sessionID] ?? "" }, set: { workspace.drafts[sessionID] = $0 })
    }
    private var attachedImages: [ClientDraftImage] { workspace.draftImages[sessionID] ?? [] }
    private var voiceDraft: ComposerVoiceDraft { workspace.voiceDraft(connection, sessionID: sessionID) }
    private var attachmentCount: Int { attachedImages.count + voiceDraft.entries.count }
    private var attachmentPicker: PadComposerAttachmentPicker {
        PadComposerAttachmentPicker(importer: importer, images: Binding(
            get: { attachedImages },
            set: { workspace.draftImages[sessionID] = $0 }
        ), target: {
            guard workspace.selection == sessionID, workspace.pending == nil else { return nil }
            let session = workspace.detailSession(sessionID)
            return .session(scope: connection.automationNotificationScope, id: sessionID,
                            logicalID: session?.logicalSessionId, binding: session?.bindingId)
        }, policy: { PadAttachmentPolicy(session: workspace.capabilities) },
           voice: voiceDraft, voiceModel: voiceModel, busy: { active in
            if active { workspace.importingImagesForSession = sessionID }
            else if workspace.importingImagesForSession == sessionID { workspace.importingImagesForSession = nil }
        }, report: workspace.reportNoticeError)
    }
    private var isSubmitting: Bool {
        workspace.pending.map { $0.draftSessionID == sessionID && $0.kind != "stop" } ?? false
    }
    private var draftIsEmpty: Bool {
        attachmentCount == 0 && !voiceDraft.busy && draft.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
    private var isSendDisabled: Bool {
        !workspace.sendControlEnabled(connection, sessionID: sessionID) || isSubmitting || voiceDraft.busy || importer.importing
            || draft.wrappedValue.utf16.count > 16000
    }
    private var canScheduleMessage: Bool {
        workspace.capabilities?.scheduleMessage == true && workspace.pending == nil
            && !draft.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && attachmentCount == 0 && !voiceDraft.busy && (workspace.draftMentions[sessionID] ?? []).isEmpty
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            editorRow
            SessionComposerToolbar(compact: toolbarCompact) {
                PadComposerSuperMode(connection: connection, workspace: workspace, sessionID: sessionID, compact: toolbarCompact)
                PadComposerPermissions(connection: connection, workspace: workspace, sessionID: sessionID, compact: toolbarCompact)
                if workspace.capabilities?.composer == true {
                    PadModelMenu(connection: connection, workspace: workspace, sessionID: sessionID,
                                 maxWidth: ComposerShellMetrics.modelMenuMaxWidth(composerWidth: composerWidth))
                        .disabled(workspace.savingPermissions)
                }
            } usage: {
                moreMenu.disabled(voiceDraft.busy)
                ScrollView(.horizontal) {
                    PadComposerUsage(connection: connection, workspace: workspace, sessionID: sessionID, compact: toolbarCompact)
                }
                .scrollIndicators(.hidden)
                .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
                .frame(height: 44)
            } voice: {
                voiceButton
            } action: {
                ComposerActionSurface(canStop: canStop) { stopButton } send: { sendButton }
            }
            .padding(.horizontal, 8)
        }
        .padding(.horizontal, 6)
        .padding(.top, 10)
        .padding(.bottom, 2)
        .background {
            // Content-owned buttons/text editing sit above this fallback.
            // Do not attach a competing parent tap to every child control.
            Button { editor.focus() } label: {
                Color.clear.contentShape(Rectangle())
            }
            .buttonStyle(.corptieContainer)
            .accessibilityHidden(true)
        }
        .task(id: "\(sessionID):\(mentionQuery != nil && connection.connected && scenePhase == .active)") {
            guard mentionQuery != nil, connection.connected, scenePhase == .active else { return }
            await loadMentionAbilities()
        }
        // Outside the glass and above the entire module, without presenting a
        // controller or stealing first responder from the editor.
        .overlay(alignment: .topLeading) {
            let suggestions = mentionSuggestions
            if mentionQuery != nil, !suggestions.isEmpty {
                GeometryReader { proxy in
                    let layout = PadMentionMenuPlacement(moduleTop: proxy.frame(in: .named("conversation-viewport")).minY,
                        moduleWidth: proxy.size.width,
                        preferredHeight: ComposerMentionMenuMetrics.height(candidateCount: suggestions.count))
                    if layout.height > 0 {
                        ComposerMentionMenu(suggestions: suggestions, selectedIndex: mentionSelectionIndex,
                                            onSelect: selectMention)
                            .frame(width: layout.width, height: layout.height)
                            .background(ComposerPalette.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                            .shadow(color: .black.opacity(0.12), radius: 4, y: 1)
                            .offset(y: layout.offsetY)
                            .accessibilityIdentifier("conversation-composer-mention-menu")
                    }
                }
            }
        }
    }

    private func voiceModel() async throws -> String? {
        let scope = connection.automationNotificationScope
        guard let target = workspace.detailSession(sessionID), let owner = target.logicalSessionId else { return nil }
        let api = ClientSessionAPI(transport: try await connection.transport())
        let model = try await api.voiceInputModel(sessionId: owner)
        guard workspace.selection == sessionID, scope == connection.automationNotificationScope,
              let current = workspace.detailSession(sessionID), current.logicalSessionId == owner,
              current.bindingId == target.bindingId else { throw CancellationError() }
        return model
    }

    @ViewBuilder private var voiceButton: some View {
        if let session = workspace.detailSession(sessionID), let owner = session.logicalSessionId {
            ComposerVoiceControl(draft: voiceDraft, available: workspace.sendControlEnabled(connection, sessionID: sessionID)
                && attachmentCount < PadAttachmentPolicy(session: workspace.capabilities).countLimit, model: voiceModel)
                .id([connection.automationNotificationScope, owner, session.bindingId, workspace.capabilities?.currentModel])
        }
    }

    private var editorRow: some View {
        VStack(alignment: .leading, spacing: 4) {
            if attachmentCount > 0 {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: ComposerShellMetrics.attachmentSpacing) {
                        ComposerVoiceChips(draft: voiceDraft)
                        ForEach(attachedImages) { image in
                            PadDraftImageChip(image: image) {
                                workspace.draftImages[sessionID]?.removeAll { $0.id == image.id }
                            }
                        }
                    }
                    .padding(.horizontal, 9)
                    .padding(.top, 8)
                    .padding(.bottom, 4)
                }
                .frame(height: ComposerShellMetrics.attachmentStripHeight)
            }
            ComposerVoiceEditor(draft: voiceDraft) {
                PadComposerTextView(
                    text: draft,
                    placeholder: PadL10n("Send an instruction"),
                    editor: editor,
                    onHeightChange: { next in if abs(inputHeight - next) > 0.5 { inputHeight = next } },
                    onFocusChange: { _ in },
                    onSelectionChange: updateMentionQuery,
                    onKey: handleKey,
                    onSubmit: submit,
                    allowsEmptyTextSubmission: isPhone && attachmentCount > 0,
                    onPasteImages: attachmentPicker.paste
                )
                .frame(height: PadComposerHeightPolicy.height(
                    text: draft.wrappedValue, measured: inputHeight, isPhone: isPhone))
                .frame(minWidth: 0, maxWidth: .infinity)
            }
            .padding(.horizontal, 10)
        }
        .dropDestination(for: Data.self, isEnabled: attachmentPicker.canAddImages) { items, _ in
            attachmentPicker.drop(items)
        }
        .background {
            GeometryReader { proxy in
                Color.clear.preference(key: PadComposerWidthKey.self, value: proxy.size.width)
            }
        }
        .onPreferenceChange(PadComposerWidthKey.self) { width in
            if let compact = ComposerToolbarDensity.compactPreference(for: width), compact != toolbarCompact {
                toolbarCompact = compact
            }
            let rounded = width.rounded(.down)
            if rounded != composerWidth { composerWidth = rounded }
        }
        .modifier(attachmentPicker)
        .onChange(of: draft.wrappedValue) { _, text in
            if text.isEmpty { inputHeight = ComposerShellMetrics.minimumInputHeight }
        }
    }

    private var stopButton: some View {
        ComposerStopControl(disabled: !workspace.stopControlEnabled(connection),
                            stopping: workspace.syncStoppingTurnID != nil || workspace.stopSubmissionInFlight,
                            action: stop)
    }

    private var sendButton: ComposerSendControl {
        let queue = workspace.messageQueue
        return ComposerSendControl(disabled: isSendDisabled, busy: isSubmitting,
            expandedHitArea: true, draftIsEmpty: draftIsEmpty,
            queue: workspace.capabilities?.messageQueue == false ? nil : queue, queueAPI: {
                let scope = connection.automationNotificationScope
                let transport = try await connection.transport()
                guard workspace.selection == sessionID, workspace.messageQueue === queue,
                      queue.sessionID == sessionID, connection.automationNotificationScope == scope,
                      workspace.capabilities?.messageQueue != false, !workspace.stopSubmissionInFlight,
                      !isSendDisabled, draftIsEmpty else { throw CancellationError() }
                return ClientSessionAPI(transport: transport)
            }, action: submit)
    }

    private var moreMenu: some View {
        Menu {
            attachmentPicker.menu
            Button {
                scheduleMessage()
            } label: {
                Label("创建定时消息", systemImage: "calendar.badge.clock")
            }
            .disabled(!canScheduleMessage)
        } label: {
            ComposerActionGlyph(systemName: "plus", tint: ComposerPalette.secondaryText,
                                weight: .semibold, showsSurface: false)
                .frame(width: 36, height: 44).contentShape(Rectangle())
        }
        .corptieIconMenuStyle()
        .menuIndicator(.hidden)
        .frame(width: 36, height: 44)
        .fixedSize()
        .accessibilityLabel("更多功能")
        .accessibilityIdentifier("composer.more-actions")
    }

    // MARK: Mentions

    private var activeMentionIDs: Set<String> {
        let text = draft.wrappedValue
        return Set((workspace.draftMentions[sessionID] ?? []).filter { text.contains("@\($0.displayName)") }.map(\.id))
    }

    private var mentionSuggestions: [ComposerMentionSuggestion] {
        guard let mentionQuery, workspace.capabilities?.sendMentions == true else { return [] }
        return ComposerMentionCatalog.suggestions(
            projects: workspace.projects.map { .init(id: $0.id, name: $0.displayName) },
            sessions: workspace.sessions.map { .init(id: $0.id, title: $0.title, projectId: $0.projectId) },
            currentSessionID: sessionID, activeMentionIDs: activeMentionIDs, query: mentionQuery.text, abilities: mentionAbilities)
    }

    private func loadMentionAbilities() async {
        do {
            let api = ClientInspectorAPI(transport: try await connection.transport())
            let value = try await api.read(sessionID: sessionID, resource: "abilities")
            try Task.checkCancellation()
            let next: [ComposerMentionCatalog.Ability] = value["abilities"].items.compactMap { item in
                guard item["available"].flag, let id = item["id"].text,
                      let kind = ComposerMentionSuggestion.Kind(rawValue: item["kind"].text ?? ""),
                      kind == .skill || kind == .mcp else { return nil }
                return .init(id: id, name: item["name"].text ?? id, kind: kind)
            }
            if mentionAbilities != next { mentionAbilities = next }
        } catch is CancellationError {} catch {
            if !mentionAbilities.isEmpty { mentionAbilities = [] }
        }
    }

    private func updateMentionQuery(_ text: String, _ selection: NSRange) {
        let query = ComposerMentionQuery.resolve(in: text, selection: selection)
        if query?.text != mentionQuery?.text { mentionSelectionIndex = 0 }
        if query != mentionQuery { mentionQuery = query }
    }

    private func submit() {
        mentionQuery = nil
        guard !isSendDisabled, !draftIsEmpty else { return }
        Task {
            await workspace.command(connection, expectedSessionID: sessionID)
        }
    }

    private func handleKey(_ key: ComposerKeyPolicy.Key, shift: Bool, hasMarkedText: Bool) -> Bool {
        let suggestions = mentionSuggestions
        let active = mentionQuery != nil && !suggestions.isEmpty
        switch ComposerKeyPolicy.action(for: key, shift: shift, hasMarkedText: hasMarkedText, mentionMenuActive: active) {
        case .passThrough:
            return false
        case .submit:
            submit()
            return true
        case .mentionMove(let delta):
            mentionSelectionIndex = (mentionSelectionIndex + delta + suggestions.count) % suggestions.count
            return true
        case .mentionSelect:
            guard suggestions.indices.contains(mentionSelectionIndex) else { mentionQuery = nil; return true }
            selectMention(suggestions[mentionSelectionIndex])
            return true
        case .mentionDismiss:
            mentionQuery = nil
            return true
        }
    }

    private func selectMention(_ suggestion: ComposerMentionSuggestion) {
        guard let mentionQuery else { return }
        let mention = ClientDraftMention(targetType: suggestion.kind.rawValue,
                                         targetId: suggestion.targetId, displayName: suggestion.displayName)
        var selected = workspace.draftMentions[sessionID] ?? []
        if !selected.contains(where: { $0.id == mention.id }) { selected.append(mention) }
        workspace.draftMentions[sessionID] = selected
        editor.replace(mentionQuery.replacementRange, with: "@\(suggestion.displayName) ")
        self.mentionQuery = nil
        mentionSelectionIndex = 0
        editor.focus()
    }
}

private struct PadComposerWidthKey: PreferenceKey {
    static let defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = nextValue() }
}

/// Model / reasoning menu beside the shell (desktop `CodexModelMenu`), driven by
/// the device composer contract; every switch is a receipt-backed request.
private struct PadModelMenu: View {
    let connection: PadConnection
    @Bindable var workspace: PadWorkspace
    let sessionID: String
    @State private var search = ""
    @State private var refreshRevision = 0
    @State private var applying = false
    @State private var failure: String?
    private var store: PadInspectorStore { workspace.inspectorStore(for: sessionID) }
    private var adapter: PadDetailConfigurationAdapter {
        .init(store: store, workspace: workspace, connection: connection, sessionID: sessionID)
    }
    let maxWidth: CGFloat

    private var configuration: ClientComposerConfiguration? { workspace.composerConfiguration }
    private var currentModelID: String { configuration?.currentModel ?? "" }
    private var isFast: Bool { ComposerServiceTier.isFast(configuration?.currentServiceTier) }
    private var currentModel: ClientComposerConfiguration.Model? {
        configuration?.models.first { $0.id == currentModelID }
    }
    private var currentModelLabel: String {
        currentModelID.isEmpty ? PadL10n("Model") : (currentModel?.name ?? currentModelID)
    }
    private var reasoningTarget: ComposerReasoningChanges.Target {
        let environment = store.snapshot?.environment
        return .init(sessionID: sessionID, provider: environment?["provider"].text ?? configuration?.providerId,
                     routingVersion: environment?["routingVersion"].number.flatMap { Int(exactly: $0) }
                        ?? workspace.capabilities?.routingVersion ?? configuration?.routingVersion,
                     modelID: currentModelID)
    }
    private var pendingReasoningLevel: String? {
        // Keep the inspector lazy for closed menus with no edits.
        let changes = workspace.composerReasoningChanges
        return changes.isEmpty ? nil : changes[reasoningTarget]
    }
    private var reasoningPending: Bool { pendingReasoningLevel != nil }
    private var currentReasoningLevel: String {
        pendingReasoningLevel ?? configuration?.currentReasoningLevel ?? currentModel?.defaultReasoningLevel ?? ""
    }
    private var reasoningLevels: [String] {
        configuration?.switchReasoning.available == true ? (currentModel?.reasoningLevels ?? []) : []
    }

    @State private var isPresented = false
    @State private var hoveringModel = false
    private var needsInspector: Bool { isPresented || reasoningPending || hoveringModel }

    var body: some View {
        Button {
            search = ""; failure = nil; refreshRevision = 0
            isPresented = true
        } label: {
            ComposerModelMenuLabel(
                modelLabel: currentModelLabel,
                reasoningShortLabel: configuration == nil
                    ? ""
                    : ComposerModelLabel.reasoningShort(currentReasoningLevel),
                isBusy: workspace.configuringComposer && !reasoningPending,
                maxWidth: maxWidth,
                showsSurface: false, isFast: isFast,
                reasoningLabels: reasoningLevels.map(ComposerModelLabel.reasoningShort)
            )
        }
        .buttonStyle(CorptieInlineButtonStyle(selected: isPresented))
        .onHover { hoveringModel = $0 && reasoningLevels.count > 1 }
        .composerReasoningWheel(enabled: hoveringModel && !isPresented && canConfigure && reasoningLevels.count > 1) { direction in
            let steps = ReasoningSliderSteps(levels: reasoningLevels, current: currentReasoningLevel)
            if let next = steps.stepped(by: direction) { selectReasoning(next, for: reasoningTarget) }
        }
        .accessibilityLabel(currentModelLabel)
        .accessibilityValue(isFast ? PadL10n("Fast") : "")
        .accessibilityHint(Text(PadL10n("打开模型与推理设置")))
        .accessibilityIdentifier("conversation-composer-model")
        .conversationCard(isPresented: $isPresented, mobileAlignment: .bottom, surface: .modelPicker,
                          dismissOnDeactivate: { !applying }) {
            if let config = configuration, let id = store.snapshot?.environment["provider"].text, !id.isEmpty {
                let provider = adapter.configuration.provider
                let choices = provider.choices.map { item in
                    let current = item.id == id
                    return ClientCatalogProvider(workspaceProvider: item.id, name: item.title,
                        available: current || (item.available && provider.canSelect),
                        models: !current || config.switchModel.available,
                        reasoning: current && config.switchReasoning.available,
                        serviceTier: current && config.switchServiceTier != nil)
                }
                let selection = SessionModelSelection(providerId: id, model: config.currentModel,
                    reasoningLevel: config.currentReasoningLevel, serviceTier: config.currentServiceTier)
                let source = reasoningTarget
                let state = SessionExecutionState(executionStatus: workspace.syncExecutionStatus ?? workspace.detailSession(sessionID)?.executionStatus)
                let nextTurn = state == .running || state == .blocked
                MobileConversationModelPicker(search: $search, providers: choices, selection: selection,
                    catalog: models(config), session: config,
                    blocked: !canConfigure || reasoningPending || workspace.configuringComposer || store.busy,
                    notice: failure ?? store.error ?? (nextTurn ? PadL10n("更改将在下一轮生效。") : nil),
                    load: { target, _ in
                        if target == id { return (models(try await adapter.reload()), nil) }
                        let api = ClientSessionAPI(transport: try await connection.transport())
                        let settings = try await api.taskCreationSettings(providerId: target)
                        guard settings.selectedProviderId == target, settings.modelError == nil,
                              let item = settings.providers.first(where: { $0.id == target && $0.available })
                        else { throw ClientConnectionError.invalidResponse }
                        return (.init(settings: settings), ClientCatalogProvider(workspaceProvider: item.id,
                            name: item.name, available: item.available, models: item.supportsModels,
                            reasoning: item.supportsReasoning, serviceTier: item.supportsServiceTier == true))
                    }, confirm: { choice, _ in
                        try await apply(choice, from: source)
                    })
            } else if let issue = failure ?? store.error {
                VStack {
                    Text(issue).font(.footnote)
                    Button("重试") { failure = nil; refreshRevision += 1 }.buttonStyle(.corptieAction)
                }.padding()
            } else {
                ProgressView().padding()
            }
        }
        .task(id: isPresented && store.connected && configuration == nil ? refreshRevision : nil) {
            guard isPresented, store.connected, configuration == nil else { return }
            do { _ = try await adapter.reload() }
            catch { if !Task.isCancelled { failure = error.localizedDescription } }
        }
        .task(id: needsInspector ? sessionID : nil) {
            if needsInspector { await store.observe(sessionID: sessionID, connection: connection) }
        }
        .onChange(of: workspace.selection) { isPresented = false }
    }

    private func models(_ value: ClientComposerConfiguration) -> ClientProviderModels {
        .init(currentModel: value.currentModel, currentReasoningLevel: value.currentReasoningLevel, models: value.models)
    }

    private var canConfigure: Bool {
        connection.connected && store.connected && store.pending == nil
            && store.snapshot?.sessionId == sessionID && workspace.selection == sessionID
    }

    /// The mobile host accepts one setting per command. Never send a later
    /// setting until the previous one has been confirmed for this route.
    private func apply(_ choice: SessionModelSelection, from source: ComposerReasoningChanges.Target) async throws {
        guard canConfigure, !applying, !reasoningPending, !workspace.configuringComposer, !store.busy,
              source == reasoningTarget, let provider = choice.providerId else {
            throw ClientDetailConfigurationFailure.unavailable
        }
        applying = true
        failure = nil
        defer { applying = false }
        let generation = connection.deliveryTransportGeneration
        let switching = store.snapshot?.environment["provider"].text != provider
        if switching {
            try await adapter.select(.provider, provider)
            guard canConfigure, generation == connection.deliveryTransportGeneration else {
                throw ClientDetailConfigurationFailure.unavailable
            }
            if let error = await workspace.refreshPreparedCapabilities(connection, sessionID: sessionID) {
                throw ClientDetailConfigurationFailure.unconfirmed(error)
            }
            guard generation == connection.deliveryTransportGeneration else { throw ClientDetailConfigurationFailure.unavailable }
            _ = try await adapter.reload()
            guard store.snapshot?.environment["provider"].text == provider,
                  workspace.capabilities?.providerId.map({ $0 == provider }) ?? true else {
                throw ClientDetailConfigurationFailure.unconfirmed(PadL10n("Provider 切换尚未确认，已停止后续设置。请刷新核对。"))
            }
        }
        guard generation == connection.deliveryTransportGeneration else { throw ClientDetailConfigurationFailure.unavailable }
        try await adapter.applySettings(choice, switchedProvider: switching)
    }

    private func selectReasoning(_ level: String, for target: ComposerReasoningChanges.Target) {
        guard canConfigure, !applying, !store.busy, !workspace.configuringComposer || reasoningPending,
              target == reasoningTarget, reasoningLevels.contains(level), level != currentReasoningLevel else { return }
        let generation = connection.deliveryTransportGeneration
        failure = nil
        workspace.composerReasoningChanges.select(level, for: target) {
            guard canConfigure, connection.deliveryTransportGeneration == generation, reasoningTarget == target,
                  workspace.capabilities?.switchReasoning?.available != false,
                  !workspace.configuringComposer else { throw ClientDetailConfigurationFailure.unavailable }
            try await adapter.select(.reasoning, level)
        } onFailure: { error in
            if workspace.selection == sessionID, reasoningTarget == target { failure = error.localizedDescription }
        }
    }
}

/// Draft image chip: a small thumbnail decoded off the main actor, never the full raster.
struct PadDraftImageChip: View {
    let image: ClientDraftImage
    let onRemove: () -> Void
    @State private var thumbnail: UIImage?
    @State private var failed = false

    var body: some View {
        ComposerAttachmentChip(image: thumbnail.map(Image.init(uiImage:)), isMissing: failed,
                               accessibilityName: image.fileName, onRemove: onRemove)
            .task(id: image.id) {
                let result = await PadOutgoingPreviews.draft(image)
                guard !Task.isCancelled else { return }
                thumbnail = result
                failed = result == nil
            }
    }
}
