import SwiftUI
import CorptieConversation

/// Targets the displayed Session, including workspace cards and detached chats.
/// Hidden controls occupy no space in the composer toolbar.
struct SessionComposerStopButton: View {
    @EnvironmentObject private var backendClient: BackendClient
    let session: TaskSession?
    var compact = false

    var body: some View {
        SessionComposerStopSurface(session: session, online: backendClient.isOnline, compact: compact, stopRequests: backendClient.stopRequests) {
            guard let session else { return }
            backendClient.interrupt(session: session, surface: .sessionDetailComposerControl)
        }
    }
}

struct SessionComposerStopSurface: View {
    let session: TaskSession?
    let online: Bool
    var compact = false
    let stopRequests: SessionStopRequests
    let interrupt: () -> Void
    var body: some View {
        ZStack {
            if let session,
               session.executionTaskStatus == .running,
               session.canInterruptNow {
                let stopping = stopRequests.contains(session)
                ComposerStopControl(disabled: !online || stopping, stopping: stopping, action: interrupt)
                .help(L10n("Stop run and pause message queue"))
                .accessibilityLabel(L10n("Stop run and pause message queue"))
                .accessibilityValue(stopping ? L10n("Stopping") : "")
                .accessibilityIdentifier("conversation-stop")
            }
        }
    }
}
