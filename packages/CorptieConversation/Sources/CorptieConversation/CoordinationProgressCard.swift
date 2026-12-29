import SwiftUI
import CorptieClientCore

enum CoordinationProgressDestination: Equatable {
    case session(String)
    case details
    case none
}

extension ClientCoordinationProgress {
    func destination(for item: ClientCoordinationProgressItem, hasAPI: Bool) -> CoordinationProgressDestination {
        if item.deliverables?.isEmpty == false || (hasAPI && (item.reportMessageId != nil || item.hasBlockerDetails && item.phase != "execution")) {
            return .details
        }
        if let session = item.sessionId, !session.isEmpty { return .session(session) }
        if !item.reason.isEmpty || !item.summary.isEmpty || (hasAPI && (item.reportMessageId != nil || reportMessageId != nil)) {
            return .details
        }
        return .none
    }
}

/// Shared bounded preview. Reading task/report detail never expands a timeline
/// row: a preview owns its pagination, network work and lazy content lifetime.
public struct CoordinationProgressCard: View {
    public let progress: ClientCoordinationProgress
    public let openSession: (String) -> Void
    private let openArtifact: ((ClientResourceFocus) -> Void)?
    public var api: (() async throws -> ClientDetailAPI)?
    @State private var selection: ClientCoordinationProgressItem?
    @State private var showingAll = false
    public init(progress: ClientCoordinationProgress, api: (() async throws -> ClientDetailAPI)? = nil,
                openArtifact: ((ClientResourceFocus) -> Void)? = nil, openSession: @escaping (String) -> Void) {
        self.progress = progress; self.api = api; self.openSession = openSession; self.openArtifact = openArtifact
    }
    public var body: some View {
        if progress.replyItemId != nil, let item = progress.items.first {
            if progress.total > 1 {
                Button { showingAll = true } label: { compactRow(item, interactive: true) }
                    .buttonStyle(.corptieContainer)
                    .accessibilityHint(Text("子任务进展", bundle: .module))
                    .sheet(isPresented: $showingAll) {
                        CoordinationProgressList(batches: [progress], api: api, openSession: openSession, openArtifact: openArtifact)
                            .frame(minWidth: 280, minHeight: 360)
                    }
            } else {
                progressRow(item, compact: true)
            }
        } else {
            fullCard
        }
    }

    private func compactRow(_ item: ClientCoordinationProgressItem, interactive: Bool) -> some View {
        HStack {
            Image(systemName: item.statusSymbol)
            Text(item.title).lineLimit(1)
            Text(LocalizedStringKey(item.statusTitle), bundle: .module)
            if progress.total > 1 { Text("共 \(progress.total) 项", bundle: .module) }
            if interactive { Image(systemName: "chevron.right") }
        }
        .font(.callout)
        .foregroundStyle(item.requiresAttention ? Color.orange : Color.secondary)
    }

    @ViewBuilder
    private func progressRow(_ item: ClientCoordinationProgressItem, compact: Bool) -> some View {
        let destination = progress.destination(for: item, hasAPI: api != nil)
        let label = Group {
            if compact { compactRow(item, interactive: destination != .none) }
            else { CoordinationProgressRow(item: item) }
        }
        switch destination {
        case .none:
            label
        case .session(let id):
            Button { openSession(id) } label: { label }
                .buttonStyle(.corptieContainer)
                .accessibilityHint(Text("打开子会话", bundle: .module))
        case .details:
            Button { selection = item } label: { label }
                .buttonStyle(.corptieContainer)
                .accessibilityHint(Text("查看任务详情", bundle: .module))
                #if os(macOS)
                .conversationCard(isPresented: Binding(get: { selection?.id == item.id }, set: { if !$0 { selection = nil } })) {
                    itemDetail(item).frame(width: 460)
                }
                #else
                .sheet(isPresented: Binding(get: { selection?.id == item.id }, set: { if !$0 { selection = nil } })) {
                    itemDetail(item).presentationDragIndicator(.visible)
                }
                #endif
        }
    }

    private func itemDetail(_ item: ClientCoordinationProgressItem) -> some View {
        CoordinationProgressItemDetail(item: item, progress: progress, api: api, openSession: openSession, openArtifact: openArtifact, closeCard: { selection = nil })
    }

    private var planStatusTitle: String? {
        if progress.pendingDecisionIds?.isEmpty == false { return "计划等待你决定" }
        switch progress.overallState {
        case "needs_attention", "waiting_decision": return "计划待核验"
        case "paused_user", "paused_budget": return "计划已暂停"
        default: return nil
        }
    }

    private var fullCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Text(progress.reclamationRequested == true ? "子任务回收" : progress.groupId == nil ? "子任务进展" : "任务进展", bundle: .module).font(.headline)
                Spacer(minLength: 8)
                if progress.reclamationRequested == true {
                    Text("已回收 \(progress.counts["delivered", default: 0])/\(progress.total)", bundle: .module)
                        .font(.caption).monospacedDigit().foregroundStyle(.secondary)
                } else {
                Text("已交付 \(progress.counts["delivered", default: 0] + progress.counts["accepted", default: 0])/\(progress.total)", bundle: .module)
                    .font(.caption).monospacedDigit().foregroundStyle(.secondary)
                    .accessibilityLabel(Text("已交付或验收 \(progress.counts["delivered", default: 0] + progress.counts["accepted", default: 0]) 项，共 \(progress.total) 项", bundle: .module))
                }
            }
            if progress.waitingForInputCount > 0 {
                Label {
                    Text("有 \(progress.waitingForInputCount) 项等待你答复", bundle: .module)
                } icon: { Image(systemName: "exclamationmark.triangle") }
                .font(.subheadline).foregroundStyle(.orange)
            }
            if let label = planStatusTitle {
                Label {
                    Text(LocalizedStringKey(label), bundle: .module)
                } icon: { Image(systemName: "clock") }
                .font(.caption).foregroundStyle(progress.pendingDecisionIds?.isEmpty == false ? Color.orange : Color.secondary)
                if let action = progress.nextAction, !action.isEmpty { Text(action).font(.caption) }
            }
            if let summary = progress.summary, !summary.isEmpty {
                Text(summary).font(.caption).foregroundStyle(.secondary).lineLimit(3)
            }
            ForEach(progress.items.prefix(3)) { item in
                progressRow(item, compact: false)
            }
            if progress.reclamationRequested != true, progress.total > 0, progress.counts["delivered", default: 0] + progress.counts["accepted", default: 0] == progress.total {
                Text("本批已交付，整体验收以集成结果为准。", bundle: .module)
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            if !progress.focus.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { Text("当前重点：\(progress.focus)", bundle: .module).font(.caption).foregroundStyle(.secondary).lineLimit(2).fixedSize(horizontal: false, vertical: true) }
            if !progress.decision.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { Label { Text("需要你决定：\(progress.decision)", bundle: .module) } icon: { Image(systemName: "questionmark.circle") }.font(.caption).lineLimit(2).fixedSize(horizontal: false, vertical: true) }
            if progress.hasMore || progress.total > 3 { Button { showingAll = true } label: { Text("查看全部 \(progress.total) 项", bundle: .module) }.buttonStyle(.corptieActionRow).font(.caption) }
        }
        .coordinationCardSurface()
        .sheet(isPresented: $showingAll) {
            CoordinationProgressList(batches: [progress], api: api, openSession: openSession, openArtifact: openArtifact)
                .frame(minWidth: 280, minHeight: 360)
        }
    }
}
private struct CoordinationProgressRow: View {
    let item: ClientCoordinationProgressItem
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    private var description: String { item.previewSummary }
    private var status: some View {
        Label { Text(LocalizedStringKey(item.statusTitle), bundle: .module) } icon: { Image(systemName: item.statusSymbol) }
            .font(.caption).foregroundStyle(item.requiresAttention ? Color.orange : Color.secondary).fixedSize(horizontal: true, vertical: false)
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            if dynamicTypeSize.isAccessibilitySize {
                Text(item.title).font(.subheadline).lineLimit(2).fixedSize(horizontal: false, vertical: true)
                status
            } else {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(item.title).font(.subheadline).lineLimit(2).fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 8)
                    status
                }
            }
            if let previous = item.previousExecutionTitle {
                Text(LocalizedStringKey(previous), bundle: .module).font(.caption).foregroundStyle(.secondary)
                    .lineLimit(2).fixedSize(horizontal: false, vertical: true)
            }
            if !description.isEmpty {
                Text(description).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        #if os(iOS)
        .frame(minHeight: 44, alignment: .leading)
        #endif
        .contentShape(Rectangle())
    }
}
/// Uses the current session's active batches, already projected from the timeline.
public struct ConversationChildProgress {
    let batches: [ClientCoordinationProgress]
    let api: () async throws -> ClientDetailAPI
    let openArtifact: (ClientResourceFocus) -> Void
    let openSession: (String) -> Void

    public init?(activeBatches batches: [ClientCoordinationProgress], owner: String,
                 api: @escaping () async throws -> ClientDetailAPI,
                 openArtifact: @escaping (ClientResourceFocus) -> Void, openSession: @escaping (String) -> Void) {
        guard !batches.isEmpty, batches.allSatisfy({ $0.parentSessionId == owner }) else { return nil }
        self.batches = batches
        self.api = api
        self.openArtifact = openArtifact
        self.openSession = openSession
    }

    var needsInput: Bool { batches.contains { $0.waitingForInputCount > 0 } }
    var isRunning: Bool { batches.contains { $0.counts["running", default: 0] > 0 } }
}

struct ChildProgressButton<Label: View>: View {
    let progress: ConversationChildProgress
    @ViewBuilder let label: () -> Label
    @State private var showing = false

    var body: some View {
        Button { showing = true } label: { label() }
            #if os(macOS)
            .conversationCard(isPresented: $showing) {
                details.frame(width: 460, height: 360)
            }
            #else
            .sheet(isPresented: $showing) { details.presentationDetents([.medium, .large]) }
            #endif
    }

    private var details: some View {
        CoordinationProgressList(batches: progress.batches, api: progress.api, openSession: progress.openSession,
                                 openArtifact: progress.openArtifact, closeCard: { showing = false })
    }
}

private struct CoordinationProgressList: View {
    let batches: [ClientCoordinationProgress]
    let api: (() async throws -> ClientDetailAPI)?
    let openSession: (String) -> Void
    let openArtifact: ((ClientResourceFocus) -> Void)?
    var closeCard: (() -> Void)? = nil
    @Environment(\.dismiss) private var dismissSheet
    private func dismiss() {
        if let closeCard { closeCard() } else { dismissSheet() }
    }
    var body: some View {
        NavigationStack {
            List {
                ForEach(batches, id: \.batchId) { progress in
                    CoordinationProgressRows(progress: progress, api: api, openSession: { session in
                        dismiss()
                        openSession(session)
                    }, openArtifact: openArtifact)
                    .id(progress.revision)
                }
            }
            .navigationTitle(Text("子任务进展", bundle: .module))
            .toolbar { Button { dismiss() } label: { Text("关闭", bundle: .module) }.buttonStyle(.corptieInline) }
        }
    }
}
private struct CoordinationProgressRows: View {
    @Environment(\.conversationStrings) private var strings
    let progress: ClientCoordinationProgress
    let api: (() async throws -> ClientDetailAPI)?
    let openSession: (String) -> Void
    let openArtifact: ((ClientResourceFocus) -> Void)?
    @State private var items: [ClientCoordinationProgressItem] = []
    @State private var nextOffset: Int? = 0
    @State private var request: Task<Void, Never>?
    @State private var loading = false
    @State private var error: String?
    var body: some View {
        Section {
            ForEach(items.isEmpty ? progress.items : items) { item in
                switch progress.destination(for: item, hasAPI: api != nil) {
                case .session(let id):
                    Button { openSession(id) } label: { CoordinationProgressRow(item: item) }
                        .buttonStyle(.corptieContainer)
                case .details:
                    NavigationLink { CoordinationProgressItemDetail(item: item, progress: progress, api: api, openSession: openSession, openArtifact: openArtifact) }
                        label: { CoordinationProgressRow(item: item) }
                case .none:
                    CoordinationProgressRow(item: item)
                }
            }
            if let error { Text(error).foregroundStyle(.red) }
            if progress.hasMore, api != nil, nextOffset != nil { Button(loading ? strings("正在加载…") : strings("加载更多")) { request = Task { await load() } }.corptieFormRow().disabled(loading) }
        }
        .task { if progress.hasMore, items.isEmpty { await load() } }
        .onDisappear { request?.cancel(); request = nil }
    }
    private func load() async {
        guard !loading, let offset = nextOffset, let api else { return }
        loading = true; defer { loading = false }
        do {
            let client = try await api()
            let page = try await client.coordinationProgressPage(sessionID: progress.parentSessionId, batchID: progress.batchId, offset: offset)
            try Task.checkCancellation(); items.append(contentsOf: page.items); nextOffset = page.nextOffset; error = nil
        } catch is CancellationError { } catch { if !Task.isCancelled { self.error = "加载失败，请重试" } }
    }
}
private struct CoordinationProgressItemDetail: View {
    let item: ClientCoordinationProgressItem
    let progress: ClientCoordinationProgress
    let api: (() async throws -> ClientDetailAPI)?
    let openSession: (String) -> Void
    let openArtifact: ((ClientResourceFocus) -> Void)?
    var closeCard: (() -> Void)? = nil
    @Environment(\.dismiss) private var dismissSheet
    private func dismiss() {
        if let closeCard { closeCard() } else { dismissSheet() }
    }
    @State private var contentHeight: CGFloat = 180
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                HStack(alignment: .top, spacing: 12) {
                    Text(item.title).font(.headline).fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                    Label { Text(LocalizedStringKey(item.statusTitle), bundle: .module) } icon: { Image(systemName: item.statusSymbol) }
                        .font(.caption).foregroundStyle(.secondary).fixedSize()
                    Button { dismiss() } label: { Image(systemName: "xmark") }
                        .buttonStyle(.corptieInline).accessibilityLabel(Text("关闭", bundle: .module))
                }
                if item.reclamationRequested == true,
                   let updated = try? Date(item.updatedAt, strategy: .iso8601.time(includingFractionalSeconds: true)) {
                    Text("最近更新 \(updated.formatted(date: .abbreviated, time: .standard))", bundle: .module)
                        .font(.caption).foregroundStyle(.secondary)
                }
                if let previous = item.previousExecutionTitle { Text(LocalizedStringKey(previous), bundle: .module).font(.caption).foregroundStyle(.secondary) }
                if !item.previewSummary.isEmpty { Text(item.previewSummary).font(.callout).textSelection(.enabled) }
                if !item.reason.isEmpty, item.reason != item.previewSummary {
                    Text(item.reason).font(.callout).foregroundStyle(.secondary).textSelection(.enabled)
                }
                if item.hasBlockerDetails {
                    CoordinationBlockerActions(item: item, progress: progress, api: api) { session in
                        dismiss()
                        openSession(session)
                    }
                }
                if let files = item.deliverables, !files.isEmpty {
                    DeliveryArtifactLinks(files: files, openArtifact: openArtifact.map { open in
                        { focus in dismiss(); open(focus) }
                    })
                }
                if let api, let reportId = item.reportMessageId ?? progress.reportMessageId {
                    CoordinationReportBody(sessionID: progress.parentSessionId, batchID: progress.batchId,
                        assignmentID: item.id, api: api).id(reportId)
                }
                if let session = item.sessionId {
                    Button { dismiss(); openSession(session) } label: { Text("打开子会话", bundle: .module) }
                        .font(.caption).buttonStyle(.corptieLink)
                }
            }
            .padding(16).frame(maxWidth: .infinity, alignment: .leading)
            .background(GeometryReader { geometry in
                Color.clear.preference(key: CoordinationPreviewHeight.self, value: geometry.size.height)
            })
        }
        .onPreferenceChange(CoordinationPreviewHeight.self) { height in
            if abs(contentHeight - height) > 1 { contentHeight = height }
        }
        #if os(macOS)
        .frame(height: min(480, max(100, contentHeight)))
        #else
        .presentationDetents([.height(min(560, max(160, contentHeight + 24))), .large])
        #endif
    }
}

private struct CoordinationReportBody: View {
    let sessionID: String
    let batchID: String
    let assignmentID: String
    let api: () async throws -> ClientDetailAPI
    @State private var report = ""
    @State private var nextOffset: Int? = 0
    @State private var request: Task<Void, Never>?
    @State private var loading = false
    @State private var error: String?
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if !report.isEmpty { Text(report).font(.callout).textSelection(.enabled) }
            if loading { ProgressView().controlSize(.small) }
            if let error { Text(LocalizedStringKey(error), bundle: .module).font(.caption).foregroundStyle(.red) }
            if nextOffset != nil, !loading {
                Button { request = Task { await loadReport() } } label: {
                    Text(report.isEmpty ? "重试读取报告" : "继续读取报告", bundle: .module)
                }.font(.caption).buttonStyle(.corptieInline)
            }
        }
        .task { if report.isEmpty { await loadReport() } }
        .onDisappear { request?.cancel(); request = nil }
    }
    private func loadReport() async {
        guard !loading, let offset = nextOffset else { return }
        loading = true; defer { loading = false }
        do {
            let client = try await api()
            let page = try await client.coordinationProgressReport(sessionID: sessionID, batchID: batchID, assignmentID: assignmentID, offset: offset)
            try Task.checkCancellation(); report += page.text; nextOffset = page.nextOffset; error = nil
        } catch is CancellationError { } catch { if !Task.isCancelled { self.error = "读取报告失败，请重试" } }
    }
}

private struct CoordinationPreviewHeight: PreferenceKey {
    static let defaultValue: CGFloat = 180
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = nextValue() }
}

/// A result can predate parent verification. Fetch the current checklist
/// through its original owner only when the user asks to see it.
private struct CoordinationResultChecklist: View {
    let owner: String
    let planID: String
    let api: () async throws -> ClientDetailAPI
    @State private var plan: ConversationExecutionPlan?
    @State private var failed = false
    @State private var attempt = 0
    var body: some View {
        Group {
            if let plan {
                ExecutionPlanChecklist(plan: plan)
            } else if failed {
                VStack {
                    Text("无法读取执行清单", bundle: .module).foregroundStyle(.secondary)
                    Button { attempt += 1 } label: { Text("重试", bundle: .module) }
                        .buttonStyle(.corptieActionRow)
                }
            } else { ProgressView().controlSize(.small) }
        }.task(id: attempt) {
            failed = false
            do {
                let response = try await api().coordinationChecklist.read(logicalSessionID: owner, planID: planID)
                try Task.checkCancellation()
                plan = response.checklist
                failed = plan == nil
            } catch { if !Task.isCancelled { failed = true } }
        }
    }
}

private extension View {
    func coordinationCardSurface() -> some View {
        padding(12).frame(maxWidth: .infinity, alignment: .topLeading)
            .modifier(ConversationSkinSurface(role: .structured, radius: 12,
                legacyFill: WorkbenchCanvasSurface.defaultColor))
    }
}

/// Only mounted for the selected shadow. A mixed transcript keeps its normal
/// scrolling, pagination and actions, with history available on demand.
public struct ShadowCoordinationHistory<Item: ConversationTimelineItem>: View {
    private let compact: Bool
    private let diagnostics: [Item]
    private let online: Bool
    private let active: Bool
    private let current: ConversationExecutionTurn?
    private let load: @MainActor () async throws -> ClientCoordinationHistory
    @State private var records: ClientCoordinationHistory?
    @State private var presented = false
    @State private var expanded = false
    @State private var failed = false
    @State private var retry = 0

    public init(compact: Bool, diagnostics: [Item], online: Bool, active: Bool,
                current: ConversationExecutionTurn?,
                load: @escaping @MainActor () async throws -> ClientCoordinationHistory) {
        self.compact = compact
        self.diagnostics = diagnostics
        self.online = online
        self.active = active
        self.current = current
        self.load = load
    }

    public var body: some View {
        if compact {
            Button { presented = true } label: { Text("协调记录", bundle: .module) }
                .buttonStyle(.corptieAction).controlSize(.small)
                .conversationCard(isPresented: $presented) {
                    history.frame(idealWidth: 440, idealHeight: 420)
                }
        } else {
            history
        }
    }

    private struct LoadKey: Equatable {
        let enabled: Bool
        let current: ConversationExecutionTurn?
        let retry: Int
    }

    private var history: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                Group {
                    if records?.shadowRole == "request" {
                        Text("请求进度", bundle: .module)
                    } else {
                        Text("最近的后台协调", bundle: .module)
                    }
                }.font(.headline)
                if !online {
                    Text("离线，重新连接后更新记录", bundle: .module).foregroundStyle(.secondary)
                } else if failed {
                    HStack {
                        Text("协调记录加载失败", bundle: .module)
                        Button { retry += 1 } label: { Text("重试", bundle: .module) }.buttonStyle(.corptieAction)
                    }
                } else if records == nil {
                    ProgressView().controlSize(.small)
                } else if let records, records.turns.isEmpty && diagnostics.isEmpty {
                    emptyLabel(records).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                ForEach(records?.turns ?? []) { turn in
                    Divider()
                    VStack(alignment: .leading, spacing: 5) {
                        HStack {
                            label(turn).fontWeight(.medium)
                            Spacer()
                            Text(verbatim: ConversationTimestampText.messageLabel(createdAt: turn.endedAt ?? turn.startedAt))
                                .font(.caption).monospacedDigit().foregroundStyle(.secondary)
                        }
                        if !turn.retired, let reason = turn.reason, !reason.isEmpty {
                            Text(verbatim: reason).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
            }
            .font(.callout).coordinationCardSurface()
            if !diagnostics.isEmpty && (records?.turns.isEmpty == true || (records == nil && (!online || failed))) {
                CoordinationFailureCard(records: diagnostics, expanded: expanded) { expanded.toggle() }
            }
        }
        .padding(12)
        .task(id: LoadKey(enabled: active && online, current: current, retry: retry)) {
            guard active && online else { return }
            failed = false
            do {
                let loaded = try await load()
                try Task.checkCancellation()
                records = loaded
            } catch { if !Task.isCancelled { failed = true } }
        }
    }

    private func emptyLabel(_ history: ClientCoordinationHistory) -> Text {
        switch history.shadowRole {
        case "summary":
            return Text("这里汇总子任务的协调记录。单条请求的进度可在主会话查看。", bundle: .module)
        case "request":
            return requestLabel(history.requestStatus)
        default:
            return Text("暂无协调记录", bundle: .module)
        }
    }

    private func requestLabel(_ status: String?) -> Text {
        switch status {
        case "accepted", "preparing": return Text("正在准备请求", bundle: .module)
        case "running": return Text("正在处理请求", bundle: .module)
        case "waiting", "blocked": return Text("请求等待中", bundle: .module)
        case "completed": return Text("请求已完成", bundle: .module)
        case "cancelled": return Text("已取消", bundle: .module)
        case "failed": return Text("请求失败", bundle: .module).foregroundColor(.orange)
        default: return Text("暂无协调记录", bundle: .module)
        }
    }

    private func label(_ turn: ClientCoordinationTurn) -> Text {
        if turn.retired { return Text("清单已停止", bundle: .module) }
        if records?.shadowRole == "request" { return requestLabel(turn.status) }
        switch SessionExecutionState(executionStatus: turn.status) {
        case .complete: return Text("协调已完成", bundle: .module)
        case .running: return Text("协调中", bundle: .module)
        case .blocked: return Text("协调等待中", bundle: .module)
        case .cancelled: return Text("已取消", bundle: .module)
        case .failed: return Text("协调失败", bundle: .module).foregroundColor(.orange)
        case nil: return Text(verbatim: turn.status)
        }
    }
}

/// Background turns have no user request to resend. Show the newest cause
/// in full and keep earlier attempts inspectable without adding retry actions.
public struct CoordinationFailureCard<Item: ConversationTimelineItem>: View {
    private let records: [Item]
    private let expanded: Bool
    private let toggle: () -> Void
    @FocusState private var focused: Bool

    public init(records: [Item], expanded: Bool, toggle: @escaping () -> Void) {
        self.records = records
        self.expanded = expanded
        self.toggle = toggle
    }

    public var body: some View {
        if let latest = records.last {
            VStack(alignment: .leading, spacing: MessageCardMetrics.contentSpacing) {
                if records.count > 1 {
                    Button(action: toggle) { header(latest) }
                        .buttonStyle(.corptieContainer).focused($focused).focusEffectDisabled()
                        .accessibilityValue(Text(expanded ? "已展开" : "已收起", bundle: .module))
                        .accessibilityIdentifier("coordination-failures.disclosure")
                } else {
                    header(latest)
                }
                reason(latest)
                if expanded {
                    ForEach(records.dropLast().reversed(), id: \.id) { record in
                        Divider()
                        VStack(alignment: .leading, spacing: 4) {
                            timestamp(record)
                            reason(record)
                        }
                    }
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            .coordinationCardSurface()
            .accessibilityIdentifier("coordination-failures")
        }
    }

    private var title: some View {
        HStack(spacing: 6) {
            Image(systemName: "exclamationmark.circle").foregroundStyle(.orange)
            Text("后台协调异常", bundle: .module).fontWeight(.semibold)
            if records.count > 1 {
                Text(verbatim: "\(records.count)").monospacedDigit()
                    .padding(.horizontal, 6).background(.primary.opacity(0.08), in: Capsule())
                Image(systemName: expanded ? "chevron.up" : "chevron.down").font(.caption2).foregroundStyle(.secondary)
            }
        }.font(.callout)
    }

    private func header(_ record: Item) -> some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 0) {
                title.fixedSize()
                Spacer(minLength: 12)
                timestamp(record).fixedSize()
            }
            VStack(alignment: .leading, spacing: 4) {
                title
                timestamp(record)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.primary.opacity(focused ? 0.12 : 0), in: RoundedRectangle(cornerRadius: 4))
        .contentShape(Rectangle())
    }

    @ViewBuilder private func timestamp(_ record: Item) -> some View {
        let label = ConversationTimestampText.messageLabel(createdAt: record.createdAt)
        if !label.isEmpty { Text(verbatim: label).monospacedDigit().font(.caption).foregroundStyle(.secondary) }
    }

    private func reason(_ record: Item) -> some View {
        let value = record.text.trimmingCharacters(in: .whitespacesAndNewlines)
        let fallback = record.timelineFailureDetail ?? ConversationErrorRecord.missingReason(
            id: record.id, turnID: record.timelineTurnID, code: record.timelineDispatchBlockCode)
        return Text(verbatim: value.isEmpty ? fallback : value)
            .font(.callout).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
    }
}

/// Shadow reports and delivery receipts appear separately from parent replies.
public struct CoordinationSummaryCard: View {
    public let event: ConversationCoordinationEvent
    public let text: String
    private let content: CoordinationSummaryContent
    private var failureTitle = "请求未完成"
    private let externalExpanded: Bool?
    private let toggleExpansion: (() -> Void)?
    private let occurredAt: Date?
    private let dismiss: (() -> Void)?
    @State private var localExpanded = false
    @State private var showingReport = false
    @State private var showingChecklist = false
    private var expanded: Bool { externalExpanded ?? localExpanded }
    public var api: (() async throws -> ClientDetailAPI)?
    @State private var retryTask: Task<Void, Never>?
    @State private var pendingCommand: ClientDetailActionRequest?
    @State private var submitting = false
    @State private var retryMessage: String?
    @State private var retryAccepted = false
    public init(event: ConversationCoordinationEvent, text: String, api: (() async throws -> ClientDetailAPI)? = nil,
                expanded: Bool? = nil, toggle: (() -> Void)? = nil, occurredAt: Date? = nil,
                dismiss: (() -> Void)? = nil) {
        self.event = event; self.api = api
        let detail = event.kind == "failure" && text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? ConversationErrorRecord.missingReason(event: event) : text
        self.text = detail
        content = CoordinationSummaryContent(kind: event.kind, text: detail)
        externalExpanded = expanded; toggleExpansion = toggle; self.occurredAt = occurredAt
        self.dismiss = dismiss
    }
    init(error: ConversationErrorRecord, api: (() async throws -> ClientDetailAPI)?, dismiss: @escaping () -> Void) {
        self.init(event: error.event, text: error.text, api: api,
                  occurredAt: error.createdAt.flatMap(ConversationTimestampText.date), dismiss: dismiss)
        if error.outcomeUnknown { failureTitle = "送达状态未确认" }
        else if error.id.hasPrefix("checklist-notice:") { failureTitle = "清单执行未完成" }
        else if error.id.hasPrefix("coordination:"), error.id.hasSuffix(":failure") { failureTitle = "后台协调异常" }
    }

    private var bodyText: String { content.text }
    private func toggleBody() {
        if let toggleExpansion { toggleExpansion() } else { localExpanded.toggle() }
    }
    private var phaseTitle: String {
        switch event.phase {
        case "reading": "读取信息"
        case "planning", "waiting_model": "处理请求"
        case "queued": "等待执行"
        case "admitting", "dispatch": "派发任务"
        case "preparing": "准备执行"
        default: "后台处理"
        }
    }
    private var title: String {
        switch event.kind {
        case "child_result":
            switch event.phase {
            case "failed": "子任务执行失败"
            case "blocked": "子任务受阻"
            case "cancelled": "子任务已取消"
            case "completed": "子任务结果待核验"
            default: "子任务回报"
            }
        case "verification_budget": "验证预算耗尽"
        case "failure": failureTitle
        case "decision": "需要你决定"
        case "receipt": "请求进展"
        case "summary": "任务汇总"
        default: "交付通知"
        }
    }
    @ViewBuilder private var titleControl: some View {
        if content.canExpand {
            Button(action: toggleBody) { heading }
                .buttonStyle(.corptieContainer)
                .accessibilityLabel(Text(expanded ? "收起汇总" : "展开汇总", bundle: .module))
                .accessibilityValue(Text(expanded ? "已展开" : "已收起", bundle: .module))
        } else { heading }
    }

    @ViewBuilder private var timestamp: some View {
        if let occurredAt {
            Text(occurredAt, format: .dateTime.month().day().hour().minute().second())
                .font(.caption2).foregroundStyle(.secondary).monospacedDigit()
        }
    }

    @ViewBuilder private var actions: some View {
        Button { copyResourceText(bodyText) } label: { Image(systemName: "doc.on.doc").font(.caption) }
            .buttonStyle(.corptieInline).foregroundStyle(.secondary).accessibilityLabel(Text("复制", bundle: .module))
        if event.kind == "failure", let dismiss {
            Button(action: dismiss) {
                Text("清除", bundle: .module).font(.callout).fixedSize()
                    #if os(iOS)
                    .frame(minWidth: 44, minHeight: 44)
                    #endif
            }
            .buttonStyle(.corptieInline)
            .accessibilityLabel(Text("清除这条错误", bundle: .module))
            .accessibilityIdentifier("conversation-error-clear")
        }
        if event.kind == "delivery", let dismiss {
            Button(action: dismiss) {
                Image(systemName: "xmark").font(.caption)
                    .padding(5)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.corptieInline).foregroundStyle(.secondary)
            .help(Text("关闭交付通知", bundle: .module))
            .accessibilityLabel(Text("关闭交付通知", bundle: .module))
        }
    }

    private var header: some View {
        HStack(spacing: 8) {
            titleControl
            Spacer(minLength: 4)
            timestamp
            actions
        }
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if event.kind == "failure" {
                ViewThatFits(in: .horizontal) {
                    header
                    VStack(alignment: .leading, spacing: 4) {
                        titleControl
                        HStack(spacing: 8) {
                            timestamp
                            Spacer(minLength: 4)
                            actions
                        }
                    }
                }
            } else { header }
            Text(content.attributed)
                .font(.system(size: 13)).lineSpacing(2)
                .lineLimit(content.canExpand && !expanded ? CoordinationSummaryContent.previewLines : nil)
                .truncationMode(.tail).textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
            if content.canExpand {
                Button(action: toggleBody) {
                    HStack(spacing: 4) {
                        Text(expanded ? "收起汇总" : "展开全文", bundle: .module)
                        Image(systemName: expanded ? "chevron.up" : "chevron.down")
                    }
                    .padding(.vertical, 4)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.corptieInline).font(.caption).foregroundStyle(.secondary)
                .accessibilityIdentifier("coordination-summary.disclosure")
                .accessibilityValue(Text(expanded ? "已展开" : "已收起", bundle: .module))
            }
            if event.kind == "child_result", let owner = event.sessionId, let api,
               event.reportId != nil || event.planId != nil {
                HStack {
                    if event.reportId != nil {
                        Button { showingChecklist = false; showingReport = true } label: {
                            Label { Text("查看报告", bundle: .module) } icon: { Image(systemName: "doc.text") }
                        }.accessibilityIdentifier("coordination-result.report")
                    }
                    if event.planId != nil {
                        Button { showingChecklist = true; showingReport = true } label: {
                            Label { Text("查看清单", bundle: .module) } icon: { Image(systemName: "checklist") }
                        }.accessibilityIdentifier("coordination-result.checklist")
                    }
                }
                .buttonStyle(.corptieAction).controlSize(.small)
                #if os(macOS)
                .conversationCard(isPresented: $showingReport) {
                    reportDetail(owner, api).frame(width: 460, height: 360)
                }
                #else
                .sheet(isPresented: $showingReport) {
                    reportDetail(owner, api).presentationDetents([.medium, .large])
                }
                #endif
            }
            if event.kind == "verification_budget", event.sessionId != nil, event.instructionId != nil, api != nil {
                if !retryAccepted { Button { retryTask = Task { await retry() } } label: {
                    Text(submitting ? "正在处理…" : "增加 3 次并继续", bundle: .module)
                }.buttonStyle(.corptieInline).disabled(submitting) }
                if let retryMessage { Text(LocalizedStringKey(retryMessage), bundle: .module).font(.caption).foregroundStyle(.secondary) }
            }
            if event.kind == "failure" {
                if event.phase != nil {
                    Text(LocalizedStringKey(phaseTitle), bundle: .module).font(.caption).foregroundStyle(.secondary)
                }
                if event.retryable == true, event.requestId != nil, event.sessionId != nil, api != nil, !retryAccepted {
                    Button { retryTask = Task { await retry() } } label: {
                        Text(submitting ? "正在处理…" : pendingCommand == nil ? "重试" : "核对重试结果", bundle: .module)
                    }.buttonStyle(.corptieInline).disabled(submitting)
                }
                if let retryMessage { Text(LocalizedStringKey(retryMessage), bundle: .module).font(.caption).foregroundStyle(.secondary) }
            }
        }.fixedSize(horizontal: false, vertical: true)
            .coordinationCardSurface()
            .onDisappear { retryTask?.cancel(); retryTask = nil }
    }
    private func reportDetail(_ owner: String, _ api: @escaping () async throws -> ClientDetailAPI) -> some View {
        VStack(spacing: 12) {
            HStack {
                Text(showingChecklist ? "主任务清单" : "子任务报告", bundle: .module).font(.headline)
                Spacer()
                Button { showingReport = false } label: { Image(systemName: "xmark") }
                    .buttonStyle(.corptieInline).accessibilityLabel(Text("关闭", bundle: .module))
            }
            ScrollView {
                if showingChecklist, let planID = event.planId {
                    CoordinationResultChecklist(owner: owner, planID: planID, api: api)
                } else if let batch = event.batchId, let report = event.reportId {
                    CoordinationReportBody(sessionID: owner, batchID: batch, assignmentID: report, api: api)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }.padding(16)
    }
    private var heading: some View {
        HStack(spacing: 6) {
            Image(systemName: event.kind == "failure" ? "exclamationmark.circle" : event.kind == "decision" ? "questionmark.circle" : event.kind == "verification_budget" ? "pause.circle" : "text.alignleft")
                .foregroundStyle(event.kind == "failure" ? Color.red : event.kind == "decision" || event.kind == "verification_budget" ? Color.orange : Color.secondary)
            Text(LocalizedStringKey(title), bundle: .module).foregroundStyle(.primary)
            if content.canExpand { Image(systemName: expanded ? "chevron.up" : "chevron.down").font(.caption2).foregroundStyle(.secondary) }
        }.font(.system(size: 12, weight: .semibold))
    }
    @MainActor private func retry() async {
        guard !submitting, let api, let session = event.sessionId, let request = event.requestId ?? event.instructionId else { return }
        submitting = true; defer { submitting = false }
        do {
            let client = try await api().nativeBusinessPolicy
            let receipt: ClientCommandReceipt
            if let pendingCommand {
                do { receipt = try await client.actionTransport.receipt(sessionID: session, requestID: pendingCommand.requestId) }
                catch let failure as ClientServiceFailure where failure.statusCode == 404 {
                    // A user click may resubmit the exact command only after the
                    // host proves no receipt exists; the idempotency ID is retained.
                    receipt = try await client.actionTransport.command(sessionID: session, request: pendingCommand)
                }
            } else {
                let command = event.kind == "verification_budget"
                    ? try await client.verificationControlCommand(sessionID: session, fields: ["action": .string("extend"), "instructionId": .string(request), "amount": .number(3), "resume": .bool(true)])
                    : try await client.coordinationRetryCommand(sessionID: session, requestID: request)
                pendingCommand = command
                receipt = try await client.actionTransport.command(sessionID: session, request: command)
            }
            try Task.checkCancellation()
            retryAccepted = receipt.status == "completed" || receipt.status == "accepted" || receipt.status == "dispatching"
            if receipt.status == "rejected" { pendingCommand = nil }
            retryMessage = retryAccepted ? (event.kind == "verification_budget" ? "增加预算与续作已受理。" : "重试请求已受理。") : receipt.status == "rejected" ? "重试未受理，请查看详情。" : "重试结果待核实，请勿重复执行。"
        } catch is CancellationError { }
        catch { if !Task.isCancelled { retryMessage = "操作失败，可核对重试结果。" } }
    }
}

extension MessageHandler {
    var canOpenSession: Bool {
        sessionId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
    }

    var detailReason: String? {
        guard let reason else { return nil }
        return ConversationStatusDetail.reason(reason, status: statusTitle, rawStatus: state, title: title)
    }
}

public struct MessageHandlerControl: View {
    @Environment(\.conversationStrings) private var strings
    public let handlers: [MessageHandler]
    public let open: (MessageHandler) -> Void

    public init(handlers: [MessageHandler], open: @escaping (MessageHandler) -> Void) {
        self.handlers = handlers
        self.open = open
    }

    public var body: some View {
        if let first = handlers.first {
            Group {
                if handlers.count == 1, first.canOpenSession {
                    Button { open(first) } label: { actionLabel(first) }
                        .buttonStyle(.corptieInline)
                        .accessibilityHint(first.decisionJobId == nil ? strings("打开子会话") : strings("查看待处理决策"))
                } else if handlers.count > 1 || first.detailReason != nil {
                    ConversationCardButton {
                        actionLabel(first)
                    } detail: { dismiss in
                        handlerList(dismiss: dismiss)
                    }
                    .accessibilityHint(Text("查看这条消息的处理方", bundle: .module))
                } else {
                    summary(first, interactive: false)
                        .foregroundStyle(.secondary)
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel(Text("\(first.title) · \(first.statusTitle)"))
                        .accessibilityAddTraits(.isStaticText)
                }
            }
            .padding(.top, 4)
        }
    }

    private func summary(_ first: MessageHandler, interactive: Bool) -> some View {
        HStack(spacing: 5) {
            if interactive { Image(systemName: "arrow.triangle.branch") }
            Text(first.title).lineLimit(1)
            if handlers.count > 1 { Text("+\(handlers.count - 1)") }
            Spacer(minLength: 0)
            Text(first.statusTitle).fixedSize()
            if interactive { Image(systemName: "chevron.right").font(.caption2) }
        }
        .font(.caption.weight(.medium))
        .padding(.vertical, 5)
    }

    private func actionLabel(_ first: MessageHandler) -> some View {
        summary(first, interactive: true)
            .foregroundStyle(.tint)
            .padding(.horizontal, 8)
            .background(.tint.opacity(0.08), in: RoundedRectangle(cornerRadius: 6))
    }

    private func handlerList(dismiss: @escaping () -> Void) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                ForEach(handlers) { handler in
                    VStack(alignment: .leading) {
                        if handler.canOpenSession {
                            Button(handler.title) { dismiss(); open(handler) }
                                .buttonStyle(.corptieActionRow)
                        } else { Text(handler.title) }
                        Text(handler.statusTitle).font(.caption)
                        if let reason = handler.detailReason { Text(reason).font(.caption) }
                    }
                }
            }.padding()
        }.frame(idealWidth: 300, idealHeight: min(320, CGFloat(handlers.count) * 82 + 24))
    }
}
