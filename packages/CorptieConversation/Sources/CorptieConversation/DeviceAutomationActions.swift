import SwiftUI
import CorptieClientCore

/// Ask for actions only when the user opens a specific automation.
public struct DeviceAutomationActions: View {
    private typealias Action = ClientAutomationDetail.Action
    private let item: ClientControlItem
    private let api: @MainActor () async throws -> ClientControlAPI
    private let changed: @MainActor () async -> Void
    @State private var detail: ClientAutomationDetail?
    @State private var pending: Action?
    @State private var working = false
    @State private var message: String?
    @State private var revision = 0

    public init(item: ClientControlItem, api: @escaping @MainActor () async throws -> ClientControlAPI,
                changed: @escaping @MainActor () async -> Void) {
        self.item = item
        self.api = api
        self.changed = changed
    }
    private func title(_ action: Action) -> String {
        switch action {
        case .run: String(localized: "立即运行", bundle: .module)
        case .resume: String(localized: "恢复运行", bundle: .module)
        case .cancel: String(localized: "取消自动化", bundle: .module)
        }
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let detail {
                if !detail.actions.isEmpty {
                    HStack {
                        ForEach(detail.actions, id: \.rawValue) { action in
                            Button(title(action)) { pending = action }.buttonStyle(.corptieAction)
                        }
                    }.disabled(working)
                }
                ForEach(detail.runs, id: \.runId) { run in
                    HStack {
                        Text(run.status)
                        Spacer()
                        if let date = ConversationTimestampText.date(from: run.completedAt ?? run.startedAt ?? run.scheduledFor ?? "") {
                            Text(date, format: .dateTime.month().day().hour().minute())
                        }
                    }.font(.caption).foregroundStyle(.secondary)
                }
            } else if message == nil { ProgressView().controlSize(.small) }
            if let message { Text(message).font(.caption).textSelection(.enabled) }
        }
        .task(id: [item.id, item.updatedAt ?? "", String(revision)]) {
            pending = nil
            detail = nil
            do {
                let value = try await api().automation(item)
                try Task.checkCancellation()
                detail = value
            } catch {
                if !Task.isCancelled { message = "当前连接无法读取自动化详情 · " + error.localizedDescription }
            }
        }
        .alert(pending.map(title) ?? "", isPresented: Binding(get: { pending != nil }, set: { if !$0 { pending = nil } }),
               presenting: pending) { action in
            Button("取消", role: .cancel) {}
            Button(title(action), role: action == .cancel ? .destructive : nil) {
                guard let detail, !working else { return }
                working = true
                Task {
                    defer { working = false }
                    do { message = try await api().perform(action, on: detail) }
                    catch { message = error.localizedDescription }
                    revision += 1
                    await changed()
                }
            }
        } message: { _ in Text(item.name) }
    }
}
