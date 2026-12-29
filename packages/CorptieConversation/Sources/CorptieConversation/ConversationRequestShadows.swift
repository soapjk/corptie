import CorptieClientCore
import SwiftUI

/// Exists only while the user is looking at this parent's requests.
/// No inventory entry, composer, read receipt or mutable shadow binding.
public struct ConversationRequestShadows: View {
    private let parent: String
    private let count: Int
    private let transport: @MainActor () async throws -> BackendTransport
    @State private var requests: [ClientCoordinationRequest]?
    @State private var expanded: String?
    @State private var failed = false

    public init(parent: String, count: Int,
                transport: @escaping @MainActor () async throws -> BackendTransport) {
        self.parent = parent
        self.count = count
        self.transport = transport
    }

    public var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 8) {
                if let requests {
                    if requests.isEmpty { Text("当前没有运行中的影子会话").foregroundStyle(.secondary) }
                    ForEach(requests) { request in
                        let selected = expanded == request.id
                        Button { expanded = selected ? nil : request.id } label: {
                            HStack {
                                Image(systemName: selected ? "chevron.down" : "chevron.right")
                                Text(verbatim: request.question.flatMap { $0.isEmpty ? nil : $0 } ?? request.messageId)
                                    .lineLimit(selected ? nil : 2)
                                Spacer(minLength: 4)
                                Text(request.statusLabel).foregroundStyle(.secondary)
                            }.contentShape(Rectangle())
                        }.buttonStyle(.corptieActionRow)
                        if selected {
                            if let shadow = request.shadowSessionId {
                                RequestShadowMessages(session: shadow, transport: transport).id(shadow)
                            } else {
                                Text("当前请求暂无可读的影子消息").foregroundStyle(.secondary)
                            }
                        }
                    }
                } else if !failed { ProgressView().controlSize(.small) }
                if failed { Text("无法读取影子会话").foregroundStyle(.secondary) }
            }.font(.callout).padding(8)
        }
        .frame(maxHeight: 280).fixedSize(horizontal: false, vertical: true)
        .task(id: count) {
            failed = false
            do {
                let api = ClientDetailAPI(transport: try await transport(), route: .pairedDevice)
                for try await document in api.businessSubscribe(sessionID: parent) {
                    try Task.checkCancellation()
                    let current = document.runningRequestShadows
                    if current != requests { requests = current }
                }
            } catch { if !Task.isCancelled { failed = true } }
        }
    }
}

private struct RequestShadowMessages: View {
    let session: String
    let transport: @MainActor () async throws -> BackendTransport
    @State private var page: ClientMessagePage?
    @State private var before: String?
    @State private var failed = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let page {
                if page.hasEarlier, let cursor = page.nextBefore {
                    Button("更早的消息") { before = cursor }.buttonStyle(.corptieInline)
                }
                if before != nil {
                    Button("最新消息") { before = nil }.buttonStyle(.corptieInline)
                }
                if page.items.isEmpty { Text("暂无消息").foregroundStyle(.secondary) }
                ForEach(page.items) { message in
                    let text = ConversationMessageDisplayText.resolve(text: message.text,
                        presentationText: message.presentationText, title: message.title, type: message.type,
                        hasImages: !message.images.isEmpty)
                    if !text.isEmpty {
                        Divider()
                        Text(verbatim: text).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            } else if failed { Text("无法读取影子消息").foregroundStyle(.secondary) }
            else { ProgressView().controlSize(.small) }
        }
        .task(id: before) {
            page = nil
            failed = false
            do {
                let client = ClientSessionAPI(transport: try await transport())
                let result = try await client.messages(sessionId: session, before: before)
                try Task.checkCancellation()
                page = result
            } catch { if !Task.isCancelled { failed = true } }
        }
    }
}
