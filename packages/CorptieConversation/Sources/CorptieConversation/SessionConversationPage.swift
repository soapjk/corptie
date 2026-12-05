import SwiftUI

/// The host owns native scrolling and editor focus. The header participates in
/// the page layout, so content and its hit regions share one viewport origin.
public struct SessionConversationPage<Header: View, Conversation: View>: View {
    private let header: Header
    private let conversation: Conversation

    public init(@ViewBuilder header: () -> Header, @ViewBuilder conversation: () -> Conversation) {
        self.header = header()
        self.conversation = conversation()
    }

    public var body: some View {
        VStack(spacing: 0) {
            header
            conversation.frame(minWidth: 0, maxWidth: .infinity, minHeight: 0, maxHeight: .infinity)
        }
        .background(WorkbenchCanvasSurface.color)
    }
}
