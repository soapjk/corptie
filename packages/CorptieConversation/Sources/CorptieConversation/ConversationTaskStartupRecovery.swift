import SwiftUI
import CorptieClientCore

/// One bounded, user-driven recovery surface for desktop and mobile.
public struct ConversationTaskStartupRecovery: View {
    private let workerSessionId: String
    private let api: @MainActor () async throws -> ClientSessionStartupAPI
    private let openSession: (String) -> Void
    private let openParent: ((String) -> Void)?
    private let localize: (String) -> String
    @State private var value: ClientSessionStartup?
    @State private var busy = false
    @State private var failure: String?
    @State private var active = true
    @State private var delivery: ClientChildDelivery?
    @State private var reclamationBatch: String?
    @Environment(\.dismiss) private var dismiss
    public init(workerSessionId: String, api: @escaping @MainActor () async throws -> ClientSessionStartupAPI,
                openSession: @escaping (String) -> Void, openParent: ((String) -> Void)? = nil,
                localize: @escaping (String) -> String = { NSLocalizedString($0, comment: "") }) {
        self.workerSessionId = workerSessionId; self.api = api; self.openSession = openSession
        self.openParent = openParent; self.localize = localize
    }
    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(localize("启动状态与恢复")).font(.title3.weight(.semibold))
                Spacer()
                if busy { ProgressView().controlSize(.small) }
            }
            .padding(20)

            ViewThatFits(in: .vertical) {
                recoveryContent.fixedSize(horizontal: false, vertical: true)
                ScrollView { recoveryContent }
            }

            Divider()
            HStack {
                Button { Task { await load(nil) } } label: {
                    Label(localize("刷新状态"), systemImage: "arrow.clockwise")
                }
                .buttonStyle(.corptieInline)
                .disabled(busy)
                Spacer()
                Button(localize("关闭")) { dismiss() }.buttonStyle(.corptieInline)
                    .keyboardShortcut(.cancelAction)
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 12)
        }
        .frame(idealWidth: 420)
        .task(id: workerSessionId) { await load(nil) }
        .onAppear { active = true }
        .onDisappear { active = false }
    }
    private var recoveryContent: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let value {
                HStack(alignment: .top, spacing: 10) {
                    Image(systemName: value.status == "ready" ? "checkmark.circle" :
                        value.status == "failed" ? "exclamationmark.triangle" : "clock")
                        .foregroundStyle(value.status == "failed" ? Color.orange : Color.secondary)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 5) {
                        Text(localize(value.status == "ready" ? "会话已就绪" : value.status == "pending"
                            ? "正在准备工作区与会话" : value.status == "failed"
                            ? "会话已保存，尚未启动。" : "尚未找到可恢复的启动记录。"))
                            .font(.headline)
                        if let error = value.error {
                            Text(localize(value.reasonKey))
                            Text(verbatim: error.code).font(.caption.monospaced())
                        }
                        if let cleanup = value.cleanupFailure {
                            Text(localize(cleanup.reasonKey))
                            if let code = cleanup.code { Text(verbatim: code).font(.caption.monospaced()) }
                        }
                    }
                    .textSelection(.enabled)
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(.quaternary, in: RoundedRectangle(cornerRadius: 10))
                if let sessionId = value.sessionId, value.status == "ready" {
                    Button(localize("打开会话")) { openSession(sessionId); dismiss() }
                        .fontWeight(.semibold)
                        .buttonStyle(.corptieActionRow)
                }
                if value.canRetry, let operation = value.startupOperationId {
                    Button(localize("重试启动")) { Task { await load(operation) } }
                        .buttonStyle(.corptieActionRow)
                        .accessibilityIdentifier("task.startup.retry")
                }
                if let cleanup = value.cleanup {
                    Text(localize(cleanup.statusTitle)).font(.subheadline)
                    if let code = cleanup.errorCode { Text(verbatim: code).font(.caption.monospaced()) }
                    if cleanup.state == "failed", cleanup.retryable {
                        Button(localize("重试清理")) { Task { await load(cleanup.operationId) } }
                            .buttonStyle(.corptieActionRow)
                    }
                } else if value.status == "failed", value.parentWorkerSessionId != nil {
                    if let delivery, let id = delivery.preservableStartupId {
                        Button(localize("保留工作树和分支，仅清理失败子会话")) {
                            Task { await reclaim(preserving: (id,delivery.operationId)) }
                        }
                        .buttonStyle(.corptieActionRow)
                    } else if let reclamationBatch {
                        Text(verbatim: reclamationBatch).font(.caption.monospaced()).textSelection(.enabled)
                    } else {
                        Button(localize("回收此子会话")) { Task { await reclaim() } }
                            .buttonStyle(.corptieActionRow)
                            .accessibilityIdentifier("task.startup.reclaim")
                    }
                }
                if let parent = value.parentWorkerSessionId, let openParent {
                    Button(localize("打开父会话")) { openParent(parent); dismiss() }
                        .buttonStyle(.corptieActionRow)
                }
            }
            if let failure { Text(failure).foregroundStyle(.secondary).textSelection(.enabled) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 20)
        .padding(.bottom, 18)
        .disabled(busy)
    }

    @MainActor private func reclaim(preserving startup: (id: String, operation: String)? = nil) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let client = try await api()
            reclamationBatch = try await client.requestReclamation(workerSessionId: workerSessionId, preserving: startup)
            delivery = nil
            failure = nil
        } catch { failure = error.localizedDescription }
    }
    @MainActor private func load(_ operation: String?) async {
        guard !busy else { return }
        busy = true; failure = nil
        defer { busy = false }
        do {
            let client = try await api()
            let result: ClientSessionStartup
            if let operation { result = try await client.retry(workerSessionId: workerSessionId, startupOperationId: operation) }
            else { result = try await client.status(workerSessionId: workerSessionId) }
            guard !Task.isCancelled, active else { return }
            value = result
            if operation != nil, result.status == "ready", let sessionId = result.sessionId {
                openSession(sessionId)
                dismiss()
                return
            }
            if result.cleanup == nil, result.status == "failed", result.parentWorkerSessionId != nil {
                delivery = try await client.deliveryStatus(workerSessionId: workerSessionId).operation
                if let reason = delivery?.errorMessage { failure = reason }
            }
        } catch {
            guard !Task.isCancelled, active else { return }
            failure = localize("无法确认启动结果，请刷新状态，不要重复创建会话。")
        }
    }
}
