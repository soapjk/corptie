import SwiftUI
import CorptieClientCore

/// Plain text and a single explicit navigation action; no history reads or timers.
public struct ConversationMessageReplySummary: View {
    private let label: String
    public let locate: (() -> Void)?
    public init(reply: ConversationMessageReply, question: String?, locate: (() -> Void)?) {
        self.init(label: reply.label(question: question), locate: locate)
    }
    public init(label: String, locate: (() -> Void)?) {
        self.label = label
        self.locate = locate
    }
    public var body: some View {
        Button { locate?() } label: {
            Label(label, systemImage: "arrow.uturn.backward")
                .font(.caption).lineLimit(2).frame(maxWidth: .infinity, alignment: .leading)
        }
        .buttonStyle(.corptieInline).foregroundStyle(.secondary).disabled(locate == nil)
        .accessibilityHint(Text("定位原问题", bundle: .module))
    }
}
