import Foundation
import SwiftUI

/// Display-only transcript. It never supplies a delivery receipt or an execution capability.
struct StartupConversationPreview: Codable, Sendable {
    struct Message: Codable, Identifiable, Sendable {
        let id: String
        let text: String
        let user: Bool
    }
    let sessionID: String
    let title: String
    let revision: Int
    let messages: [Message]
}

struct StartupConversationPreviewView: View {
    let preview: StartupConversationPreview
    var body: some View {
        VStack(alignment: .leading) {
            Text(preview.title).font(.headline)
            Label(L10n("正在准备本地数据…"), systemImage: "clock").font(.caption).foregroundStyle(.secondary)
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    ForEach(preview.messages) { message in
                        Text(verbatim: message.text).textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: message.user ? .trailing : .leading)
                    }
                }
            }
            .defaultScrollAnchor(.bottom)
        }.padding()
    }
}
