import SwiftUI
import CorptieConversation
import CorptieClientCore

/// The first local timeline row uses the same native renderer as persisted messages.
struct CreationConversationTimeline<Footer: View>: View {
    @ObservedObject var draft: UnifiedCreationDraft
    let retry: () -> Void
    @ViewBuilder let footer: () -> Footer

    var body: some View {
        SessionConversationPage {
            EmptyView()
        } timeline: { _ in
            if let input = draft.submission {
                AppKitChatTimelineView(sessionID: input.requestID, rows: [
                    AppKitChatTimelineRow(id: input.messageID, contentRevision: 0,
                        nativeText: input.text, copyText: input.text, nativeStyle: .user,
                        title: "", metadata: "", expandableTurnId: nil, isExpanded: false,
                        showsHeader: false, images: input.imageURLs.map {
                            ChatTimelineImage(managedPath: $0.path, displayURL: $0, originalPath: $0.path)
                        })
                ], scrollToBottomRevision: 0, followsLatest: .constant(true),
                   onToggleExpansion: { _ in }, centersReadingLane: true, awaitsFirstSubmission: true)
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
                            if !draft.discardPending && (draft.failedCreation?.allowsDiscard != true || draft.failedCreation?.canRetry == true) {
                                Button(L10n("重试原操作"), action: retry).buttonStyle(.corptieAction)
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
            }
            .fixedSize(horizontal: false, vertical: true)
            .modifier(WorkbenchReadingLane(compact: false))
        }
        .onAppear { draft.followupEditor.resumePresentation() }
    }
}
