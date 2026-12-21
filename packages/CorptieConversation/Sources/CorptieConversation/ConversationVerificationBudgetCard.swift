import SwiftUI
import CorptieClientCore

/// Shared across desktop and paired clients. Loads on presentation/state change
/// or explicit refresh only; it does not poll while a verification is running.
public struct ConversationVerificationBudgetCard: View {
    @Environment(\.conversationStrings) private var strings
    private let logicalSessionID: String?
    private let refreshID: String
    private let api: @MainActor () async throws -> ClientVerificationBudgetAPI
    @State private var budgets: [VerificationBudget] = []
    @State private var busy = false
    @State private var error: String?
    @State private var loadGeneration = 0
    @State private var pending: (instruction: String, stop: Bool, request: String)?
    public init(logicalSessionID: String?, refreshID: String = "", api: @escaping @MainActor () async throws -> ClientVerificationBudgetAPI) {
        self.logicalSessionID = logicalSessionID; self.refreshID = refreshID; self.api = api
    }
    public var body: some View {
        ConversationDetailModuleCard(title: strings("验证预算"), systemImage: "checkmark.shield") {
            VStack(alignment: .leading, spacing: 8) {
                Text("父子任务共享额度。仅约束统一验证入口，其他执行通道仍可绕过。", bundle: .module)
                    .font(.caption).foregroundStyle(.secondary)
                if budgets.isEmpty { Text("尚无验证记录", bundle: .module).font(.caption).foregroundStyle(.secondary) }
                ForEach(budgets) { budget in
                    VStack(alignment: .leading, spacing: 6) {
                        if let instruction = budget.instruction { Text(instruction).font(.caption).lineLimit(2) }
                        HStack {
                            Text("验证 \(budget.used)/\(budget.limit)", bundle: .module).monospacedDigit()
                            Spacer()
                            Text(budget.running ? strings("运行中") : budget.paused ? strings("已暂停") : budget.runs.last?.status == "passed" ? strings("已通过") : strings("可验证"))
                                .font(.caption).foregroundStyle(.secondary)
                        }
                        HStack {
                            Button(strings("追加 1 次")) { Task { await update(budget, stop: false) } }
                                .buttonStyle(.corptieAction)
                            Button(strings("停止")) { Task { await update(budget, stop: true) } }.buttonStyle(.corptieAction).disabled(budget.stopped)
                        }.disabled(busy || (pending != nil && pending?.instruction != budget.id))
                        DisclosureGroup(strings("验证记录")) {
                            ForEach(Array(budget.runs.enumerated()), id: \.element.id) { index, run in
                                Text("\(index + 1). \(label(run.status))").font(.caption)
                            }
                            Text("详细输出见原执行消息。", bundle: .module).font(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
                if let error { Text(error).font(.caption).foregroundStyle(.red) }
                Button(strings("刷新")) { Task { await load() } }.buttonStyle(.corptieAction).disabled(busy)
            }
        }
        .task(id: "\(logicalSessionID ?? ""):\(refreshID)") { await load() }
    }
    private func label(_ status: String) -> String {
        switch status {
        case "passed": return strings("通过")
        case "failed": return strings("未通过")
        case "running", "reserved": return strings("执行中")
        case "not_started": return strings("未启动")
        default: return strings("结果未知，请查看原执行记录")
        }
    }
    @MainActor private func load() async {
        loadGeneration += 1; let generation = loadGeneration
        do { let service = try await api(); let result = try await service.read(logicalSessionID: logicalSessionID)
            guard !Task.isCancelled, generation == loadGeneration else { return }; budgets = result; error = nil
        } catch { if !Task.isCancelled, generation == loadGeneration { self.error = error.localizedDescription } }
    }
    @MainActor private func update(_ budget: VerificationBudget, stop: Bool) async {
        guard !busy else { return }
        if let pending, pending.instruction != budget.id || pending.stop != stop {
            error = strings("请先重试上一次操作以确认结果。"); return
        }
        busy = true; defer { busy = false }
        let request = pending?.request ?? UUID().uuidString
        pending = (budget.id, stop, request)
        do { let service = try await api()
            try await service.update(logicalSessionID: logicalSessionID, instructionID: budget.id, stop: stop, requestID: request)
            pending = nil; await load()
        } catch { self.error = error.localizedDescription }
    }
}

public struct VerificationBudgetSettingsView: View {
    @Environment(\.conversationStrings) private var strings
    private let api: @MainActor () async throws -> ClientVerificationBudgetAPI
    @State private var limit = 3
    @State private var saved: Int?
    @State private var busy = false
    @State private var error: String?
    public init(api: @escaping @MainActor () async throws -> ClientVerificationBudgetAPI) { self.api = api }
    private var stepper: some View {
        LabeledContent {
            HStack(spacing: 6) {
                Text(strings.format("%lld 次", limit)).monospacedDigit()
                Stepper(strings.format("默认 %lld 次", limit), value: $limit, in: 1...100)
                    .labelsHidden().disabled(busy || saved == nil)
            }
        } label: { Text("默认次数", bundle: .module) }
    }

    private var saveButton: some View {
        Button(strings("保存验证预算")) { Task { await save() } }
            .buttonStyle(.corptieAction)
            .disabled(busy || saved == nil || saved == limit)
    }

    public var body: some View {
        Group {
            #if os(macOS)
            ProviderSettingsRow(strings("指令验证预算")) {
                VStack(alignment: .leading, spacing: 8) {
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 24) { stepper.frame(width: 244); saveButton }
                        VStack(alignment: .leading, spacing: 8) { stepper; saveButton }
                    }
                    Text("只影响新建预算，已有额度不变。仅约束统一验证入口，原生 Shell 等其他通道仍可绕过。", bundle: .module)
                        .font(.caption).foregroundStyle(.secondary)
                    if let error { Text(error).font(.caption).foregroundStyle(.red) }
                }
            }
            #else
            VStack(alignment: .leading, spacing: 8) {
                Text("指令验证预算", bundle: .module).font(.headline)
                Stepper(strings.format("默认 %lld 次", limit), value: $limit, in: 1...100).disabled(busy || saved == nil)
                Text("只影响新建预算，已有额度不变。仅约束统一验证入口，原生 Shell 等其他通道仍可绕过。", bundle: .module)
                    .font(.caption).foregroundStyle(.secondary)
                Button(strings("保存验证预算")) { Task { await save() } }
                    .fontWeight(.semibold)
                    .buttonStyle(.corptieActionRow)
                    .disabled(busy || saved == nil || saved == limit)
                if let error { Text(error).font(.caption).foregroundStyle(.red) }
            }
            #endif
        }.task {
            do { let service = try await api(); let result = try await service.defaultLimit()
                guard !Task.isCancelled else { return }; limit = result; saved = result
            } catch { self.error = error.localizedDescription }
        }
    }
    @MainActor private func save() async {
        busy = true; defer { busy = false }
        do { let service = try await api(); saved = try await service.defaultLimit(limit); error = nil }
        catch { self.error = error.localizedDescription }
    }
}
