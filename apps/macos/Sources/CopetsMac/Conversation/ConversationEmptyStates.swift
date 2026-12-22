import AppKit
import CorptieClientCore
import CorptieConversation
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

struct ConversationWelcomeView: View {
    @ObservedObject private var appLanguage = AppLanguageController.shared
    let isAssistant: Bool
    let isFirstRunAssistant: Bool

    private var subtitle: String {
        if isAssistant && isFirstRunAssistant {
            return L10n("If you’re unsure how to use this app, ask me right here.\nYou’re also welcome to discuss anything else.")
        }
        return L10n(isAssistant ? "Ask me about Corptie, or tell me what you'd like to work on."
            : "Describe a goal, ask a question, or share something to explore.")
    }

    var body: some View {
        ConversationWelcomeContent(title: L10n("Start with an idea"),
            subtitle: subtitle,
            symbol: isAssistant ? "bubble.left.and.bubble.right" : "text.bubble",
            emphasizesSubtitle: isAssistant && isFirstRunAssistant)
            .environment(\.locale, appLanguage.locale)
    }
}

struct QuickReplyField: View {
    @Binding var text: String
    var isFocused: FocusState<Bool>.Binding
    let isSending: Bool
    let placeholder: String
    let onInteract: () -> Void
    let send: () -> Void

    var body: some View {
        HStack(spacing: 4) {
            ChatInputTextView(
                text: $text,
                placeholder: placeholder,
                font: .systemFont(ofSize: 10.5, weight: .medium),
                textInsetHeight: 2,
                onFocusChange: { focused in
                    isFocused.wrappedValue = focused
                    if focused {
                        onInteract()
                    }
                },
                onSubmit: sendIfPossible
            )
                .frame(height: 20)
                .padding(.leading, 7)
                .padding(.trailing, 3)
                .padding(.vertical, 2)

            Button {
                sendIfPossible()
            } label: {
                if isSending {
                    ProgressView()
                        .controlSize(.small)
                        .frame(width: 20, height: 20)
                } else {
                    Image(systemName: "paperplane.fill")
                        .font(.system(size: 9.5, weight: .bold))
                        .frame(width: 20, height: 20)
                }
            }
            .buttonStyle(.corptieInline)
            .foregroundStyle(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? CorptiePalette.disabledText : CorptiePalette.softBlue)
            .disabled(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isSending)
            .help(L10n("Send reply"))
        }
        .frame(height: 26)
        .simultaneousGesture(TapGesture().onEnded(onInteract))
        .background(isFocused.wrappedValue ? CorptiePalette.inputFillFocused : CorptiePalette.inputFill, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
    }

    private func sendIfPossible() {
        if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isSending {
            return
        }
        send()
    }
}

struct SessionNotReadyComposerNotice: View {
    @EnvironmentObject private var backendClient: BackendClient

    let session: TaskSession
    let reason: SessionNotReadyReason

    var body: some View {
        SessionNotReadyComposerSurface(backendClient: backendClient, session: session, reason: reason)
    }
}

struct SessionNotReadyComposerSurface: View {
    let backendClient: BackendClient
    let session: TaskSession
    let reason: SessionNotReadyReason
    var renderInputs: SessionPageRenderInputs? = nil
    @State private var showingStartupRecovery = false

    private var allowsActions: Bool {
        guard let renderInputs else { return true }
        return renderInputs.actionSession(generation: renderInputs.activity.generation) != nil
    }

    var body: some View {
        HStack(alignment: .center, spacing: 9) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(.orange)

            if session.awaitingStartupBinding {
                if session.status == .failed, let workerSessionId = session.workerSessionId {
                    Text(L10n(ClientSessionStartup.failureReasonKey(reason.message)))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                    Button(L10n("删除失败的会话…"), role: .destructive) {
                        guard allowsActions else { return }
                        backendClient.delete(session: session)
                    }
                    .buttonStyle(.corptieAction)
                    .controlSize(.small)
                    .disabled(!allowsActions || ClientWorkspaceScope.isScoped(session.id))
                    Button(L10n("启动状态与恢复")) { showingStartupRecovery = true }
                        .buttonStyle(.corptieAction)
                        .controlSize(.small)
                        .disabled(!allowsActions)
                        .sheet(isPresented: $showingStartupRecovery) {
                            ConversationTaskStartupRecovery(workerSessionId: workerSessionId, api: {
                                let transport = try BackendTransport(endpoint: BackendEndpoint(backendClient.baseURL))
                                return ClientSessionStartupAPI(transport: transport, route: .desktop,
                                    logicalSessionID: session.logicalSessionId ?? session.external?.logicalSessionId)
                            }, openSession: { _ in
                                // The reservation keeps its ID. Updating the snapshot
                                // also preserves selection if the user moved elsewhere.
                                Task { await AppStateSyncController.shared.refreshSnapshot() }
                            }, localize: L10n)
                        }
                } else {
                    ProgressView().controlSize(.small)
                    Text(L10n("正在准备工作区与会话")).font(.caption).foregroundStyle(.secondary)
                }
            } else if reason.shouldOfferRestartRecovery && !ClientWorkspaceScope.isScoped(session.id) {
                Text(reason.presentationMessage)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                if session.actions?.restart?.available == true {
                    Button(L10n("Restart Session")) {
                        guard allowsActions else { return }
                        backendClient.restart(session: session)
                    }
                    .buttonStyle(.corptieAction)
                    .controlSize(.small)
                    .disabled(!allowsActions || renderInputs?.restart?.isActive == true
                        || backendClient.restartingSessionIds.contains(session.id))
                }
            } else {
                SessionPreparationNotice(sessionID: ClientWorkspaceScope.parse(session.id)?.resource ?? session.id, api: {
                    if ClientWorkspaceScope.isScoped(session.id) {
                        return ClientSessionPreparationAPI(transport: try await DesktopSessionSync.transport(for: session.id), route: .paired)
                    }
                    let transport = try BackendTransport(endpoint: BackendEndpoint(backendClient.baseURL))
                    return ClientSessionPreparationAPI(transport: transport, route: .desktop)
                }, refreshSnapshot: {
                    guard allowsActions else { return nil }
                    if ClientWorkspaceScope.isScoped(session.id) {
                        await backendClient.refreshWorkspaceCapabilities(for: session)
                        return nil
                    }
                    await AppStateSyncController.shared.refreshSnapshot()
                    return AppStateStore.shared.syncError
                }, activity: renderInputs?.activity, fallbackReason: fallbackReason)
            }

            Spacer(minLength: 8)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .help("\(reason.presentationMessage)（\(reason.code)）")
        .background(
            Color.orange.opacity(0.07),
            in: RoundedRectangle(cornerRadius: 10, style: .continuous)
        )
    }

    /// Keep a reason visible while automatic preparation is in flight.
    private var fallbackReason: String {
        let detail = reason.message.trimmingCharacters(in: .whitespacesAndNewlines)
        return detail.isEmpty ? "会话不可用（\(reason.code)）" : "会话不可用：\(detail)"
    }
}

struct ReadOnlyComposer: View {
    let reason: String?
    let isRecovering: Bool

    var body: some View {
        HStack(spacing: 8) {
            Group {
                if isRecovering {
                    ProgressView()
                        .controlSize(.small)
                } else {
                    Image(systemName: "lock.fill")
                        .font(.system(size: 11, weight: .bold))
                }
            }
            .frame(width: 28, height: 28)
            .foregroundStyle(CorptiePalette.secondaryText)

            Text(reason ?? "This session is read-only in Corptie.")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(CorptiePalette.secondaryText)
                .lineLimit(2)

            Spacer(minLength: 0)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .corptieFormPanel(cornerRadius: 12)
    }
}

struct WorkspaceMissingComposer: View {
    @EnvironmentObject private var backendClient: BackendClient
    let status: WorkspaceRecoveryStatus
    let sessionID: String

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "folder.badge.questionmark")
                .font(.system(size: 13, weight: .bold))
                .frame(width: 28, height: 28)
                .foregroundStyle(.red)

            Text(L10n("This Session is unavailable because its Workspace is missing. Rebuild the Workspace to continue."))
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(CorptiePalette.secondaryText)
                .lineLimit(2)

            Spacer(minLength: 0)

            if status.canRebuild == true, backendClient.selectedSession?.id == sessionID {
                Button(L10n("Rebuild Workspace")) {
                    guard backendClient.selectedSession?.id == sessionID else { return }
                    backendClient.recoverSelectedWorkspace(action: "rebuild")
                }
                .buttonStyle(.corptiePrimary)
                .controlSize(.small)
                .disabled(backendClient.isRecoveringWorkspace)
            }

            if backendClient.isRecoveringWorkspace {
                ProgressView().controlSize(.small)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(Color.red.opacity(0.09), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }
}

struct OfflineView: View {
    let error: String?

    var body: some View {
        VStack(spacing: 10) {
            Image(systemName: "bolt.horizontal.circle")
                .font(.system(size: 34, weight: .light))
                .foregroundStyle(.orange)
            Text(L10n("Backend offline"))
                .font(.system(size: 15, weight: .semibold))
            Text(error ?? "Start the Node.js runtime to see agent tasks.")
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(CorptiePalette.secondaryText)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

@MainActor
func backendDisconnectedSessionMessage(wasExecuting: Bool) -> String {
    if wasExecuting {
        return L10n("Backend connection was lost while this Session was running. Its execution may have been interrupted; wait for reconnection before retrying.")
    }
    return L10n("Backend connection was lost. This Session is read-only until Corptie reconnects.")
}

struct BackendDisconnectedSessionView: View {
    let wasExecuting: Bool

    var body: some View {
        HStack(alignment: .top, spacing: 9) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(.orange)
            Text(backendDisconnectedSessionMessage(wasExecuting: wasExecuting))
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(.primary)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 9)
        .background(Color.orange.opacity(0.12), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }
}

struct SessionMessageLoadFailureView: View {
    let error: String
    let retry: () -> Void

    var body: some View {
        VStack(spacing: 10) {
            Image(systemName: "exclamationmark.bubble")
                .font(.system(size: 34, weight: .light))
                .foregroundStyle(.orange)
            Text(L10n("Messages could not be loaded"))
                .font(.system(size: 15, weight: .semibold))
            Text(error)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(CorptiePalette.secondaryText)
                .multilineTextAlignment(.center)
                .textSelection(.enabled)
            Button(L10n("Reload messages"), action: retry)
                .buttonStyle(.corptiePrimary)
                .controlSize(.small)
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

struct ReadyEmptyView: View {
    var body: some View {
        VStack(spacing: 10) {
            Image(systemName: "checkmark.circle")
                .font(.system(size: 34, weight: .light))
                .foregroundStyle(CorptiePalette.connected)
            Text(L10n("Backend ready"))
                .font(.system(size: 15, weight: .semibold))
            Text(L10n("Click the + button in the lower-left corner to create a session."))
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(CorptiePalette.secondaryText)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
