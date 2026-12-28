import SwiftUI
import CorptieConversation
import CorptieClientCore

/// The first local timeline row uses the same native renderer as persisted messages.
struct CreationConversationTimeline<Footer: View>: View {
    @ObservedObject var draft: UnifiedCreationDraft
    @ViewBuilder let footer: () -> Footer
    @State private var entered = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let requestID = draft.submission?.requestID ?? draft.requestID
        let transition = ComposerCreationTransition.shared
        let moving = !reduceMotion && transition.concealedSessionID == requestID
        let entering = moving && !entered
        return SessionConversationPage {
            EmptyView()
        } timeline: { _ in
            if let input = draft.submission {
                AppKitChatTimelineView(sessionID: input.requestID, rows: [
                    AppKitChatTimelineRow(id: input.requestID, contentRevision: 0,
                        nativeText: input.displayText, copyText: input.text, nativeStyle: .user,
                        title: "", metadata: "", expandableTurnId: nil, isExpanded: false,
                        showsHeader: false, images: input.imageURLs.map {
                            ChatTimelineImage(managedPath: $0.path, displayURL: $0, originalPath: $0.path)
                        })
                ], scrollToBottomRevision: 0, followsLatest: .constant(true),
                   onToggleExpansion: { _ in }, centersReadingLane: true, awaitsFirstSubmission: true)
                .animation(moving ? .smooth(duration: 0.28).delay(0.055) : nil) { content in
                    content.offset(y: entering ? 14 : 0)
                }
                .animation(moving ? .easeOut(duration: 0.127).delay(0.055) : nil) { content in
                    content.opacity(entering ? 0 : 1)
                }
            }
        } jump: {
            EmptyView()
        } actions: {
            EmptyView()
        } editor: {
            VStack(spacing: 8) {
                if let error = draft.error {
                    Text(error).foregroundStyle(.red).textSelection(.enabled).lineLimit(4).help(error)
                    HStack {
                        if draft.discardPending && draft.busy {
                            ProgressView().controlSize(.small)
                            Text(L10n("正在删除…"))
                        } else {
                            if !draft.discardPending && draft.failedCreation == nil {
                                Button(L10n("返回编辑"), action: draft.editFailedSubmission).buttonStyle(.corptieAction)
                            }
                            if let receipt = draft.failedCreation, receipt.allowsDiscard {
                                Button(L10n("删除失败的会话…"), role: .destructive) {
                                    guard let input = draft.submission,
                                          FailedCreationCleanup.confirm(receipt, title: input.initialTitle, restoringDraft: true),
                                          draft.failedCreation == receipt else { return }
                                    draft.discardFailedCreation { receipt in
                                        try await FailedCreationCleanup.delete(receipt, baseURL: BackendClient.shared.baseURL)
                                    }
                                }
                                .buttonStyle(.corptieAction)
                                .accessibilityIdentifier("creation.discard")
                            }
                        }
                    }
                    .disabled(draft.busy)
                }
                footer()
                    .background(ComposerTransitionAnchor(sessionID: requestID))
                    .animation(moving ? .easeOut(duration: 0.136) : nil) { content in
                        content.opacity(moving && !transition.revealing ? 0 : 1)
                    }
            }
            .fixedSize(horizontal: false, vertical: true)
            .modifier(WorkbenchReadingLane())
        }
        .onAppear {
            entered = true
            draft.followupEditor.resumePresentation()
        }
        .onChange(of: draft.error) { _, error in
            if error != nil { transition.cancel(sessionID: requestID) }
        }
        .onChange(of: reduceMotion) { _, reduced in
            if reduced { transition.cancel(sessionID: requestID) }
        }
        .onDisappear { transition.cancel(sessionID: requestID) }
    }
}
