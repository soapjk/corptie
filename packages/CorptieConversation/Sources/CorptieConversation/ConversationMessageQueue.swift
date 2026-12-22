import SwiftUI
import CorptieClientCore

/// Mounted only inside the shortcut card. The collapsed bar observes a
/// constant-size summary and never requests, formats or lays out previews.
public struct ConversationMessageQueue: View {
    let state: ClientMessageQueueState
    let enabled: Bool
    let api: @MainActor () async throws -> ClientSessionAPI
    private struct Row: Identifiable {
        let item: ClientQueuedMessage
        let position: Int
        var id: String { item.id }
    }

    @State private var rows: [Row] = []
    @State private var next: String?
    @State private var loadedRevision: Int?
    @State private var loadID: UUID?
    @State private var action: Action?
    @State private var failure: String?

    private enum Action: Equatable { case toggle, cancel(String) }

    public init(state: ClientMessageQueueState, enabled: Bool = true,
                api: @escaping @MainActor () async throws -> ClientSessionAPI) {
        self.state = state
        self.enabled = enabled
        self.api = api
    }

    private var connected: Bool { enabled && state.live }

    public var body: some View {
        if let summary = state.summary {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text("\(summary.count)").monospacedDigit()
                    Spacer(minLength: 4)
                    Button { perform(.toggle, summary) } label: {
                        if action == .toggle || state.isResuming { ProgressView().controlSize(.small) }
                        else {
                            Label {
                                Text(LocalizedStringKey(summary.paused ? "继续队列" : "暂停队列"), bundle: .module)
                            } icon: { Image(systemName: summary.paused ? "play.fill" : "pause.fill") }
                        }
                    }
                    .buttonStyle(.corptieInline)
                    .accessibilityIdentifier("message-queue-toggle")
                    .disabled(!connected || action != nil || state.isResuming)
                }
                if let failure {
                    HStack {
                        Text(LocalizedStringKey(failure), bundle: .module)
                            .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                        Button { Task { await load() } } label: { Text("重试", bundle: .module) }
                            .buttonStyle(.corptieInline)
                            .disabled(!connected || loadID != nil)
                    }
                }
                if summary.count == 0 {
                    Text("暂无排队消息", bundle: .module).foregroundStyle(.secondary)
                } else if loadedRevision == summary.revision {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 6) {
                            ForEach(rows) { entry in
                                Divider()
                                row(entry.item, position: entry.position, summary: summary)
                            }
                            if let next {
                                Button { Task { await load(after: next) } } label: {
                                    if loadID != nil { ProgressView().controlSize(.small) }
                                    else { Text("加载更多", bundle: .module) }
                                }.buttonStyle(.corptieActionRow)
                                .disabled(!connected || loadID != nil || action != nil)
                            }
                        }
                    }
                    .frame(maxHeight: 220)
                    .fixedSize(horizontal: false, vertical: true)
                } else if failure == nil && connected {
                    ProgressView().controlSize(.small)
                }
            }
            .font(.callout)
            .task(id: connected ? summary.revision : nil) {
                guard connected, loadedRevision != summary.revision else { return }
                if summary.count == 0 {
                    rows.removeAll()
                    next = nil
                    loadedRevision = summary.revision
                    return
                }
                await load()
            }
        }
    }

    private func row(_ item: ClientQueuedMessage, position: Int, summary: ClientMessageQueueSummary) -> some View {
        HStack(alignment: .center, spacing: 8) {
            Text("\(position)").monospacedDigit().foregroundStyle(.secondary)
            VStack(alignment: .leading, spacing: 3) {
                if !item.text.isEmpty {
                    Text(verbatim: item.text).lineLimit(3).fixedSize(horizontal: false, vertical: true)
                }
                if item.imageCount > 0 {
                    Label {
                        Text("图片", bundle: .module) + Text(" × \(item.imageCount)")
                    } icon: { Image(systemName: "photo") }
                    .foregroundStyle(.secondary)
                }
            }.frame(maxWidth: .infinity, alignment: .leading)
            Button(role: .destructive) { perform(.cancel(item.id), summary) } label: {
                Group {
                    if action == .cancel(item.id) { ProgressView().controlSize(.small) }
                    else { Text("取消", bundle: .module) }
                }
                .fixedSize()
                #if os(iOS)
                .frame(minWidth: 44, minHeight: 44)
                #endif
            }
            .buttonStyle(.corptieAction)
            .disabled(!connected || action != nil || state.isResuming)
            .accessibilityLabel(Text("取消排队消息", bundle: .module) + Text(" \(position)"))
            .accessibilityHint(Text(verbatim: item.text))
            .accessibilityIdentifier("message-queue-cancel-\(position)")
        }
        .accessibilityElement(children: .contain)
    }

    private func perform(_ operation: Action, _ summary: ClientMessageQueueSummary) {
        guard connected, action == nil, !state.isResuming else { return }
        action = operation
        failure = nil
        Task {
            defer { action = nil }
            do {
                if operation == .toggle, summary.paused {
                    try await state.resume(generation: summary.generation, api: api)
                    return
                }
                let client = try await api()
                guard connected else { return }
                switch operation {
                case .toggle:
                    let updated = try await client.setMessageQueuePaused(sessionId: state.sessionID,
                        paused: true, generation: summary.generation)
                    if connected { state.accept(updated) }
                case .cancel(let id):
                    try await client.cancelQueuedMessage(sessionId: state.sessionID, operationId: id)
                    if state.summary?.revision == summary.revision { await load() }
                }
            } catch {
                let changed = ["MESSAGE_NOT_QUEUED", "MESSAGE_QUEUE_CHANGED"].contains((error as? ClientServiceFailure)?.code ?? "")
                await load()
                failure = changed ? "队列已变化，请查看最新状态" : "操作未确认，请核对队列状态"
            }
        }
    }

    private func load(after: String? = nil) async {
        guard connected else { return }
        let id = UUID()
        loadID = id
        failure = nil
        defer { if loadID == id { loadID = nil } }
        do {
            let page = try await api().messageQueue(sessionId: state.sessionID, after: after)
            guard !Task.isCancelled, connected, loadID == id,
                  page.summary.revision >= (state.summary?.revision ?? 0) else { return }
            state.accept(page.summary)
            if after != nil {
                guard loadedRevision == page.summary.revision, next == after else { return }
            } else {
                rows.removeAll(keepingCapacity: false)
            }
            let start = rows.count + 1
            rows.append(contentsOf: page.items.enumerated().map { Row(item: $0.element, position: start + $0.offset) })
            next = page.next
            loadedRevision = page.summary.revision
        } catch {
            if !Task.isCancelled, loadID == id { failure = "无法读取消息队列" }
        }
    }
}
