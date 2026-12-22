import SwiftUI
import CorptieClientCore

/// Local presentation only. Requests stay in server order with stable IDs.
struct ConversationRequestWindow {
    static let pageSize = 10
    static let maximumCount = 100
    private(set) var limit = ConversationRequestWindow.pageSize
    mutating func showMore() { limit = min(Self.maximumCount, limit + Self.pageSize) }
    mutating func collapse() { limit = Self.pageSize }
}

/// One shared native control; no timer, global observation or optimistic state.
public struct ConversationTaskCoordinationControl: View {
    @Environment(\.conversationStrings) private var strings
    @Environment(\.conversationSuperMode) private var superMode
    public let enabled: Bool
    public let updating: Bool
    public let canChangeMode: Bool
    public let onChange: (Bool) -> Void
    public let dispatches: [ClientWorkerSessionCoordinationDispatch]
    public let execution: ClientCoordinationExecution?
    public var onRequestControl: ((String, String) -> Void)?
    @State private var reportsExpanded = false
    @State private var requestWindow = ConversationRequestWindow()
    private var explanation: String {
        if let reason = execution?.reason, !reason.isEmpty { return reason }
        return "开启后由请求影子承接用户指令；子任务始终由汇总影子管理，关闭后仍会交付和回收。"
    }
    public init(enabled: Bool, updating: Bool = false, canChangeMode: Bool = true, dispatches: [ClientWorkerSessionCoordinationDispatch] = [], execution: ClientCoordinationExecution? = nil, onRequestControl: ((String, String) -> Void)? = nil, onChange: @escaping (Bool) -> Void) {
        self.enabled = enabled; self.updating = updating; self.onChange = onChange
        self.canChangeMode = canChangeMode
        self.execution = execution
        self.onRequestControl = onRequestControl
        self.dispatches = Array(dispatches.prefix(5))
    }
    public var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            #if !os(macOS)
            TaskCoordinationToggle(enabled: enabled, updating: updating,
                supported: execution?.status != "unsupported", onChange: onChange)
                .disabled(!canChangeMode)
            #endif
            if superMode?.enabled ?? enabled {
                Text(execution?.statusLabel ?? "执行限制尚未验证")
                    .font(.caption).foregroundStyle(.secondary)
            }
            Text(LocalizedStringKey(explanation), bundle: .module)
                .font(.caption).foregroundStyle(.secondary)
            if let requests = execution?.requests, !requests.isEmpty {
                ForEach(requests.prefix(requestWindow.limit)) { request in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(request.question ?? "请求").lineLimit(2)
                            if let error = request.errorMessage {
                                Text(error).foregroundStyle(.secondary).lineLimit(3)
                            }
                        }
                        Spacer(minLength: 0)
                        Text(request.statusLabel).foregroundStyle(.secondary)
                        if let onRequestControl, let operation = request.controlAction {
                            Button(request.status == "failed" ? strings("重试") : strings("停止")) {
                                onRequestControl(request.requestId, operation)
                            }.buttonStyle(.corptieInline)
                            .accessibilityLabel(strings(request.status == "failed" ? "重试此请求" : "停止此请求"))
                        }
                    }.font(.caption)
                }
                if requests.count > ConversationRequestWindow.pageSize {
                    HStack(spacing: 12) {
                        Text("已显示 \(min(requestWindow.limit, requests.count))/\(requests.count) 条")
                            .foregroundStyle(.secondary)
                        if requestWindow.limit < min(requests.count, ConversationRequestWindow.maximumCount) {
                            Button(strings("显示更多")) { requestWindow.showMore() }.buttonStyle(.corptieInline)
                        }
                        if requestWindow.limit > ConversationRequestWindow.pageSize {
                            Button(strings("收起")) { requestWindow.collapse() }.buttonStyle(.corptieInline)
                        }
                    }.font(.caption)
                }
            }
            if let shadow = execution?.shadow {
                HStack(spacing: 8) {
                    Text(shadow.statusLabel)
                    if shadow.pendingDecisions > 0 {
                        Text("待决策 \(shadow.pendingDecisions) 项")
                    }
                }.font(.caption).foregroundStyle(.secondary)
                if let timestamp = shadow.lastReportAt,
                   let date = try? Date(timestamp, strategy: .iso8601.year().month().day().time(includingFractionalSeconds: true).timeZone(separator: .omitted)) {
                    Text("最后汇总：\(date.formatted(date: .abbreviated, time: .shortened))")
                        .font(.caption2).foregroundStyle(.secondary)
                }
                if !shadow.reports.isEmpty {
                    DisclosureGroup(strings("后台汇总"), isExpanded: $reportsExpanded) {
                        if reportsExpanded {
                            ForEach(shadow.reports) { report in
                                Text(report.text)
                                    .font(.caption).textSelection(.enabled)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(.vertical, 4)
                            }
                        }
                    }.font(.caption)
                }
            }
            ForEach(dispatches) { item in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(item.title).lineLimit(1)
                    Spacer(minLength: 0)
                    Text(item.statusLabel).foregroundStyle(.secondary)
                }.font(.caption)
            }
        }
        .onChange(of: execution?.requests?.isEmpty) { _, empty in
            if empty != false { requestWindow.collapse() }
        }
    }
}

/// A paired Session can supply its composer setting to both Detail presentations.
/// The card still applies its own authorization and Provider restrictions.
public struct ConversationSuperModeSetting: Equatable, Sendable {
    private let mode: ClientSessionSuperMode
    private let scope: ClientDetailBusinessScope
    public var workerSessionID: String? { mode.workerSessionID }
    public var ownerID: String { mode.ownerID }
    public var enabled: Bool { mode.enabled }
    public let available: Bool
    public let setMode: @MainActor @Sendable (Bool, String) async -> String?

    public init(mode: ClientSessionSuperMode, scope: ClientDetailBusinessScope, available: Bool,
                setMode: @escaping @MainActor @Sendable (Bool, String) async -> String?) {
        self.mode = mode
        self.scope = scope
        self.available = available
        self.setMode = setMode
    }

    // A closure rebuilt for the same Session and credential is the same action.
    public static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.mode == rhs.mode && lhs.scope == rhs.scope && lhs.available == rhs.available
    }
}

public extension EnvironmentValues {
    @Entry var conversationSuperMode: ConversationSuperModeSetting? = nil
}

/// The same capability-aware switch, without operational reports in the compact Detail card.
struct TaskCoordinationToggle: View {
    @Environment(\.conversationSuperMode) private var mode
    @State private var failure: String?
    let enabled: Bool
    var updating = false
    var supported = true
    var workerSessionID: String?
    let onChange: (Bool) -> Void

    var body: some View {
        let matches = workerSessionID == nil || mode == nil || workerSessionID == mode?.workerSessionID
        let current = matches ? mode?.enabled ?? enabled : enabled
        Toggle(isOn: Binding(get: { current }, set: { target in
            guard matches else { return }
            guard let mode else { onChange(target); return }
            guard mode.available else { return }
            failure = nil
            Task { failure = await mode.setMode(target, mode.ownerID) }
        })) {
            Text("Super Agent 模式", bundle: .module)
        }
            .toggleStyle(.switch)
            .disabled(!matches || updating || mode?.available == false || (!current && !supported))
            .accessibilityIdentifier("task.coordination.toggle")
            .help(Text("开启后由请求影子承接用户指令；子任务始终由汇总影子管理，关闭后仍会交付和回收。", bundle: .module))
        if let failure { Text(failure).font(.caption).foregroundStyle(.red) }
    }
}

/// Small shared status surface; no independent observation, polling or animation.
struct ShadowCoordinationStatus: View {
    @Environment(\.conversationStrings) private var strings
    let shadow: ClientShadowCoordination
    let canRecover: Bool
    let recover: () -> Void
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                Text(shadow.statusLabel).foregroundStyle(.secondary)
                if shadow.canRecover == true {
                    Button(strings("恢复汇总"), action: recover)
                        .buttonStyle(.corptieInline).disabled(!canRecover)
                        .accessibilityIdentifier("task.shadow.recover")
                }
            }
            if let reason = shadow.recoveryReason, !reason.isEmpty {
                Text(reason).foregroundStyle(.secondary).lineLimit(3).textSelection(.enabled)
            }
        }.font(.caption)
    }
}
