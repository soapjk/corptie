import SwiftUI
import CorptieConversation

/// The first local timeline row uses the same native renderer as persisted messages.
struct CreationConversationTimeline<Footer: View>: View {
    @ObservedObject var draft: UnifiedCreationDraft
    let retry: () -> Void
    @ViewBuilder let footer: () -> Footer

    var body: some View {
        VStack(spacing: 0) {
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
            VStack {
                if let error = draft.error {
                    Text(error).foregroundStyle(.red).textSelection(.enabled)
                    Button(L10n("重试原操作"), action: retry).disabled(draft.busy)
                }
                footer()
            }
            .modifier(WorkbenchReadingLane(compact: false))
        }
        .onAppear { draft.followupEditor.resumePresentation() }
    }
}

struct CreationRecoveryButton: View {
    @ObservedObject var draft: UnifiedCreationDraft

    var body: some View {
        if draft.error != nil {
            Button {
                guard let submission = draft.submission, let service = draft.creationService else { return }
                draft.start(submission, service: service)
            } label: {
                Label(L10n("重试原操作") + " · " + (draft.submission?.text ?? ""), systemImage: "exclamationmark.circle")
                    .lineLimit(1)
            }
        }
    }
}
