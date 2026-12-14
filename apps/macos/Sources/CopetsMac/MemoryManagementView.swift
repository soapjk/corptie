import SwiftUI
import CorptieConversation

enum MemoryTopicChoices {
    struct Choice: Identifiable { let id: String; let title: String }
    static let values: [Choice] = [
        .init(id: "personal", title: "个人信息"), .init(id: "life", title: "生活"),
        .init(id: "fitness_health", title: "健身健康"),
        .init(id: "work_project", title: "工作项目"), .init(id: "programming", title: "编程开发"),
        .init(id: "communication", title: "交互沟通"), .init(id: "product", title: "产品体验"),
        .init(id: "finance", title: "财务投资"), .init(id: "learning_creative", title: "学习创作"),
        .init(id: "other", title: "其他")
    ]
    static let contexts: [Choice] = [
        .init(id: "all", title: "所有会话"), .init(id: "development", title: "开发任务"),
        .init(id: "fitness", title: "健身讨论"), .init(id: "personal", title: "个人生活"),
        .init(id: "work", title: "工作讨论"), .init(id: "finance", title: "财务投资"),
        .init(id: "creative", title: "创作学习")
    ]
    static func title(_ id: String) -> String { values.first { $0.id == id }?.title ?? id }
}

private struct MemoryMultiChoiceMenu: View {
    let title: String
    let choices: [MemoryTopicChoices.Choice]
    let excluded: String?
    let limit: Int
    @Binding var selection: Set<String>

    private var selectedTitles: String {
        guard !selection.isEmpty else { return "无" }
        return selection.sorted().map { id in choices.first { $0.id == id }?.title ?? id }
            .joined(separator: "、")
    }

    var body: some View {
        Menu {
            ForEach(choices.filter { $0.id != excluded }) { choice in
                Button {
                    if selection.contains(choice.id) { selection.remove(choice.id) }
                    else if selection.count < limit { selection.insert(choice.id) }
                } label: {
                    Text("\(selection.contains(choice.id) ? "✓ " : "")\(choice.title)")
                }
                .disabled(!selection.contains(choice.id) && selection.count >= limit)
            }
        } label: {
            Text("\(title)：\(selectedTitles)")
        }
        .corptieIconMenuStyle()
        .onChange(of: excluded) { _, newValue in
            if let newValue { selection.remove(newValue) }
        }
    }
}

enum ScopedMemoryPreference {
    static func isAvailable(ownerType: String, kind: String) -> Bool {
        ["global", "project", "task"].contains(ownerType) && kind == "preference"
    }

    static func deliveryMode(enabled: Bool, contexts: Set<String>) -> String {
        enabled && !contexts.isEmpty ? "applicable_preference" : "on_demand"
    }

    static func contextTitles(_ contexts: [String]) -> String {
        contexts.map { id in MemoryTopicChoices.contexts.first { $0.id == id }?.title ?? id }
            .joined(separator: " · ")
    }
}

private struct ScopedMemoryPreferenceControls: View {
    @Binding var contexts: Set<String>
    @Binding var enabled: Bool

    var body: some View {
        MemoryMultiChoiceMenu(title: "适用场景", choices: MemoryTopicChoices.contexts,
            excluded: nil, limit: 4, selection: $contexts)
            .accessibilityIdentifier("memory.preference.contexts")
        Toggle("在适用场景主动提供", isOn: $enabled)
            .disabled(contexts.isEmpty)
            .accessibilityIdentifier("memory.preference.delivery")
            .onChange(of: contexts) { _, next in
                if next.isEmpty { enabled = false }
            }
    }
}

@MainActor
enum MemoryScopeLayer: String, CaseIterable {
    case task = "task"
    case project
    case global
    case agent

    var title: String {
        switch self {
        case .task: L10n("CorptieTask Memory")
        case .project: L10n("Project Memory")
        case .global: L10n("Global Memory")
        case .agent: L10n("Role Long-term Memory")
        }
    }
    var icon: String {
        switch self {
        case .task: "checklist"
        case .project: "target"
        case .global: "globe"
        case .agent: "person.crop.circle.badge.checkmark"
        }
    }
}

@MainActor
enum MemoryOriginLayer: Int, CaseIterable {
    case userKept
    case agentCandidate
    case agentDurable
    case systemManaged
    case inactive
    private static let timestampFormatter = ISO8601DateFormatter()

    var title: String {
        switch self {
        case .userKept: L10n("Kept by me")
        case .agentCandidate: L10n("Suggested by Role")
        case .agentDurable: L10n("Active extracted Memory")
        case .systemManaged: L10n("System checkpoints and consolidation")
        case .inactive: L10n("Disabled, replaced or expired")
        }
    }
    var explanation: String {
        switch self {
        case .userKept: L10n("Memories explicitly kept or manually added by you.")
        case .agentCandidate: L10n("Candidates awaiting review; they do not participate in recall.")
        case .agentDurable: L10n("Trusted durable knowledge available within this scope.")
        case .systemManaged: L10n("Recoverable pre-compaction checkpoints and audited consolidation results.")
        case .inactive: L10n("Preserved for audit but excluded from normal recall.")
        }
    }

    static func classify(_ memory: MemoryItem, now: Date = Date()) -> Self {
        let inactiveStatuses = ["superseded", "archived", "rolled_back"]
        let expired = memory.expiresAt.flatMap(timestampFormatter.date(from:)).map { $0 <= now } ?? false
        if memory.revokedAt != nil || expired || inactiveStatuses.contains(memory.promotionStatus ?? "") { return .inactive }
        if memory.sourceType == "user" { return .userKept }
        if memory.promotionStatus == "candidate" || memory.trustLevel == "untrusted" {
            return .agentCandidate
        }
        if ["system", "consolidated", "pre_compaction"].contains(memory.sourceType) { return .systemManaged }
        return .agentDurable
    }
}

struct MemoryManagementView: View {
    enum Scope: Equatable {
        case owner(type: String, id: String)
        case global
    }

    let scope: Scope
    let embedsListInParentScrollView: Bool
    private let client = EntityAPIClient.shared
    @State private var memories: [MemoryItem] = []
    @State private var extractionJobs: [MemoryExtractionJob] = []
    @State private var query = ""
    @State private var selectedLayer = "all"
    @State private var kind = "all"
    @State private var selectedTopic = "all"
    @State private var status = "current"
    @State private var includeRevoked = false
    @State private var isLoading = false
    @State private var editingMemory: MemoryItem?
    @State private var revokingMemory: MemoryItem?
    @State private var historyMemory: MemoryItem?
    @State private var reviewingMemory: MemoryItem?
    @State private var isAddingMemory = false
    @State private var selectedForMerge = Set<String>()
    @State private var isMerging = false
    @State private var expandedMemoryIDs: Set<String> = []

    init(scope: Scope, embedsListInParentScrollView: Bool = false) {
        self.scope = scope
        self.embedsListInParentScrollView = embedsListInParentScrollView
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            scopeExplanation
            if scope == .global { extractionStatus }
            controls
            if isLoading && memories.isEmpty {
                Spacer()
                ProgressView().frame(maxWidth: .infinity)
                Spacer()
            } else if filteredMemories.isEmpty {
                ContentUnavailableView(
                    L10n("No memories"),
                    systemImage: "brain",
                    description: Text(L10n("No Memory matches the current scope and filters."))
                )
            } else {
                layeredList
                if client.browsedMemoriesHasMore {
                    Button(L10n("Load more memories")) {
                        Task {
                            isLoading = true
                            defer { isLoading = false }
                            memories = await client.loadMoreMemories() ?? memories
                        }
                    }
                    .buttonStyle(.corptieAction)
                    .frame(maxWidth: .infinity, alignment: .center)
                }
            }
            if let error = client.errorMessage, !error.isEmpty {
                Text(error).font(.caption).foregroundStyle(.red)
            }
        }
        .task(id: reloadKey) {
            await load()
            if scope == .global { extractionJobs = await client.memoryExtractionJobs() ?? [] }
        }
        .sheet(item: $editingMemory) { memory in
            MemoryTagEditor(memory: memory) { content, keywords, topic, secondaryTopics, appliesTo, deliveryMode in
                if let updated = await client.updateMemory(memoryId: memory.id, content: content,
                    tags: memory.tags ?? [], keywords: keywords, primaryTopic: topic,
                    secondaryTopics: secondaryTopics,
                    appliesTo: appliesTo, deliveryMode: deliveryMode) {
                    replace(updated)
                    return true
                }
                return false
            }
        }
        .sheet(isPresented: $isAddingMemory) {
            MemoryCreationSheet(scope: scope) { memory in
                memories.insert(memory, at: 0)
            }
        }
        .sheet(isPresented: $isMerging) {
            MemoryMergeSheet(memories: selectedMemoriesForMerge) { content in
                if await client.consolidateMemories(
                    memoryIds: selectedMemoriesForMerge.map(\.id), content: content
                ) != nil {
                    selectedForMerge.removeAll()
                    await load()
                    return true
                }
                return false
            }
        }
        .alert(L10n("Disable Memory recall?"), isPresented: Binding(
            get: { revokingMemory != nil },
            set: { if !$0 { revokingMemory = nil } }
        )) {
            Button(L10n("Disable recall"), role: .destructive) {
                guard let memory = revokingMemory else { return }
                Task {
                    if let updated = await client.revokeMemory(memoryId: memory.id, reason: "Revoked from Memory Inspector") {
                        replace(updated)
                    }
                    revokingMemory = nil
                }
            }
            Button(L10n("Cancel"), role: .cancel) { revokingMemory = nil }
        } message: {
            Text(L10n("The Memory will stop participating in recall. Its content and audit history remain available, and it can be enabled again."))
        }
        .sheet(item: $historyMemory) { memory in
            MemoryAuditSheet(memory: memory) { updated in replace(updated) }
        }
        .sheet(item: $reviewingMemory) { memory in
            MemoryReviewSheet(memory: memory) { updated in replace(updated) }
        }
    }

    private var controls: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                TextField(L10n("Search memories"), text: $query).textFieldStyle(.roundedBorder)
                Button { isAddingMemory = true } label: { Label(L10n("Add Memory"), systemImage: "plus") }
                    .buttonStyle(.corptiePrimary)
                Button { Task {
                    await load()
                    if scope == .global { extractionJobs = await client.memoryExtractionJobs() ?? extractionJobs }
                } } label: { Image(systemName: "arrow.clockwise") }
                    .buttonStyle(.corptieInline)
                    .help(L10n("Refresh"))
            }
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 150, maximum: 210), alignment: .leading)], alignment: .leading, spacing: 8) {
                if scope == .global {
                    CorptiePicker(L10n("Memory layer"), selection: $selectedLayer) {
                        Text(L10n("All scopes")).tag("all")
                        ForEach(MemoryScopeLayer.allCases, id: \.self) { Text($0.title).tag($0.rawValue) }
                    }.labelsHidden()
                }
                CorptiePicker(L10n("Kind"), selection: $kind) {
                    Text(L10n("All kinds")).tag("all")
                    ForEach(["skill", "procedure", "dev_experience", "fact", "lesson", "preference", "feedback", "episodic"], id: \.self) {
                        Text(MemoryPresentationLabels.kind($0)).tag($0)
                    }
                }.labelsHidden()
                CorptiePicker(L10n("Status"), selection: $status) {
                    Text(L10n("Current memories")).tag("current")
                    Text(L10n("All statuses")).tag("all")
                    ForEach(["active", "candidate", "superseded", "promoted_to_skill", "archived", "rolled_back"], id: \.self) {
                        Text(MemoryPresentationLabels.status($0)).tag($0)
                    }
                }.labelsHidden()
                CorptiePicker(L10n("主题"), selection: $selectedTopic) {
                    Text(L10n("所有主题")).tag("all")
                    ForEach(MemoryTopicChoices.values) { Text($0.title).tag($0.id) }
                }.labelsHidden()
                Toggle(L10n("显示已停用"), isOn: $includeRevoked).toggleStyle(.checkbox)
                if canMerge { Button(L10n("Merge selected")) { isMerging = true }.buttonStyle(.corptieAction) }
            }
        }.frame(maxWidth: 1040, alignment: .leading)
    }

    private var extractionStatus: some View {
        let pending = extractionJobs.filter { $0.state == "queued" || $0.state == "running" }
        let retrying = pending.filter { $0.retryAt != nil }
        let blocked = extractionJobs.filter { $0.state == "blocked" }
        let skipped = extractionJobs.filter { $0.state == "skipped" }
        return VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 12) {
                Label(L10n("Extraction queue"), systemImage: "clock.arrow.circlepath")
                    .font(.caption.bold())
                Text("\(pending.count) \(L10n("pending")) · \(retrying.count) \(L10n("retrying"))")
                    .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                if !blocked.isEmpty || !skipped.isEmpty {
                    Text("\(blocked.count) \(L10n("Paused")) · \(skipped.count) \(L10n("Skipped"))")
                        .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                }
                Spacer()
            }
            if let failed = blocked.first ?? retrying.first, let reason = failed.lastError {
                Text("\(failed.sessionId): \(reason)")
                    .font(.caption2).foregroundStyle(.secondary).lineLimit(1)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private var scopeExplanation: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "square.3.layers.3d")
                .foregroundStyle(.tint)
            VStack(alignment: .leading, spacing: 2) {
                Text(scopeTitle).font(.headline)
                Text(scopeSubtitle).font(.caption).foregroundStyle(.secondary)
            }
            Spacer()
        }
        .padding(10)
        .background(Color.accentColor.opacity(0.07), in: RoundedRectangle(cornerRadius: 9))
    }

    private var scopeTitle: String {
        switch scope {
        case .global: L10n("Layered Memory Inspector")
        case let .owner(type, _): MemoryScopeLayer(rawValue: type)?.title ?? L10n("Structured Memory")
        }
    }

    private var scopeSubtitle: String {
        switch scope {
        case .global:
            L10n("Task → Project → Global memories apply across their scopes. Role memories remain a separate legacy layer.")
        case .owner(type: "agent", id: _):
            L10n("Only this Role's structured long-term layer is managed here. Project, CorptieTask, and runtime file memories remain separate.")
        case .owner(type: "project", id: _):
            L10n("Shared Project context. CorptieTask-local and Role long-term memories are managed separately.")
        case .owner(type: "task", id: _):
            L10n("The most specific task-local layer and the first layer considered during recall.")
        case .owner:
            L10n("Structured Memory for the selected owner.")
        }
    }

    private var layeredList: some View {
        Group {
            if embedsListInParentScrollView {
                memoryRows
            } else {
                ScrollView { memoryRows }
            }
        }
    }

    private var memoryRows: some View {
        LazyVStack(alignment: .leading, spacing: 16) {
            ForEach(scopeLayersWithContent, id: \.self) { layer in
                if scope == .global {
                    Label("\(layer.title) · \(memories(in: layer).count)", systemImage: layer.icon)
                        .font(.title3.bold())
                        .padding(.top, 4)
                }
                ForEach(MemoryOriginLayer.allCases, id: \.self) { origin in
                    let rows = memories(in: layer, origin: origin)
                    if !rows.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            HStack(alignment: .firstTextBaseline) {
                                Text(origin.title).font(.subheadline.bold())
                                Text("\(rows.count)").font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                                Spacer()
                            }
                            Text(origin.explanation).font(.caption).foregroundStyle(.secondary)
                            ForEach(rows) { memory in memoryRow(memory) }
                        }
                    }
                }
                if scope == .global { Divider() }
            }
        }
        .padding(.vertical, 2)
    }

    private func memoryRow(_ memory: MemoryItem) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(alignment: .firstTextBaseline) {
                Text(MemoryPresentationLabels.kind(memory.kind)).font(.caption.bold())
                    .padding(.horizontal, 7).padding(.vertical, 2)
                    .background(Color.accentColor.opacity(0.12), in: Capsule())
                Text(MemoryScopeLayer(rawValue: memory.ownerType)?.title ?? memory.ownerType)
                    .font(.caption).foregroundStyle(.secondary)
                Spacer()
                Text(MemoryPresentationLabels.recallState(memory))
                    .font(.caption.bold())
                    .foregroundStyle(memory.revokedAt == nil ? Color.secondary : Color.red)
            }
            let canCollapse = memory.content.count > 300 || memory.content.filter { $0 == "\n" }.count > 5
            Text(memory.content).font(.body).textSelection(.enabled)
                .lineLimit(canCollapse && !expandedMemoryIDs.contains(memory.id) ? 6 : nil)
                .fixedSize(horizontal: false, vertical: true)
            if canCollapse {
                Button(L10n(expandedMemoryIDs.contains(memory.id) ? "收起全文" : "展开全文")) {
                    if !expandedMemoryIDs.insert(memory.id).inserted { expandedMemoryIDs.remove(memory.id) }
                }.buttonStyle(.corptieLink).font(.callout)
            }
            if (memory.keywords ?? []).isEmpty, let tags = memory.tags, !tags.isEmpty {
                Text(tags.map { "#\($0)" }.joined(separator: "  "))
                    .font(.caption).foregroundStyle(.secondary)
            }
            if let topic = memory.primaryTopic {
                Text(MemoryTopicChoices.title(topic))
                    .font(.caption.bold()).foregroundStyle(.secondary)
            }
            if let secondary = memory.secondaryTopics, !secondary.isEmpty {
                Text(secondary.map(MemoryTopicChoices.title).joined(separator: " · "))
                    .font(.caption).foregroundStyle(.secondary)
            }
            if let keywords = memory.keywords, !keywords.isEmpty {
                Text(keywords.map { "#\($0)" }.joined(separator: "  "))
                    .font(.caption).foregroundStyle(.secondary)
            }
            if memory.deliveryMode == "applicable_preference" {
                Text("主动适用：\(ScopedMemoryPreference.contextTitles(memory.appliesTo ?? []))")
                    .font(.caption).foregroundStyle(.secondary)
            }
            DisclosureGroup(L10n("来源与技术详情")) {
                VStack(alignment: .leading, spacing: 7) {
                    Text(memory.ownerId).font(.caption.monospaced()).textSelection(.enabled)
                    if let sourceSessionId = memory.sourceSessionId {
                        Label(sourceSessionId, systemImage: "arrow.triangle.branch").font(.caption).textSelection(.enabled)
                    }
                    if let evidence = memory.structured?.extraction?.evidence {
                        Text(evidence).font(.caption).foregroundStyle(.secondary)
                            .textSelection(.enabled)
                    }
                    if let rationale = memory.structured?.extraction?.rationale {
                        Text(rationale).font(.caption).foregroundStyle(.secondary)
                    }
                    VStack(alignment: .leading, spacing: 5) {
                        metadata("source", memory.sourceType)
                        metadata("trust", memory.trustLevel ?? "untrusted")
                        metadata("confidence", String(format: "%.0f%%", (memory.confidence ?? 0) * 100))
                        metadata("usage", "\(memory.usageCount ?? 0)")
                        metadata("updated", memory.updatedAt ?? memory.createdAt)
                        if let promoted = memory.promotedSkillId { metadata("promoted", promoted) }
                        if let replacement = memory.replacesMemoryId { metadata("impact", "replaced by \(replacement)") }
                        else { metadata("impact", memory.ownerType == "agent" ? "all Role sessions" : "this \(memory.ownerType)") }
                    }
                }.padding(.top, 6)
            }.font(.callout)
            HStack {
                if memory.promotionStatus == "active" && memory.trustLevel == "trusted"
                    && memory.revokedAt == nil {
                    Toggle(L10n("Select for merge"), isOn: Binding(
                        get: { selectedForMerge.contains(memory.id) },
                        set: { selected in
                            if selected { selectedForMerge.insert(memory.id) }
                            else { selectedForMerge.remove(memory.id) }
                        }
                    ))
                    .toggleStyle(.checkbox)
                    .labelsHidden()
                    .help(L10n("Select for merge"))
                }
                Button(L10n("Edit Memory")) { editingMemory = memory }.buttonStyle(.corptieLink)
                    .disabled(memory.revokedAt != nil)
                Button(L10n("History")) { historyMemory = memory }.buttonStyle(.corptieLink)
                if memory.promotionStatus == "candidate" && memory.sourceType == "extracted" {
                    Button(L10n("Review candidate")) { reviewingMemory = memory }.buttonStyle(.corptieLink)
                }
                if memory.revokedAt == nil {
                    Button(L10n("Disable recall"), role: .destructive) { revokingMemory = memory }.buttonStyle(.corptieLink)
                } else {
                    Button(L10n("Enable recall")) {
                        Task {
                            if let restored = await client.restoreMemory(memoryId: memory.id, reason: "Enabled from Memory Inspector") {
                                replace(restored)
                            }
                        }
                    }.buttonStyle(.corptieLink)
                }
            }
        }
        .padding(14)
        .frame(maxWidth: 1040, alignment: .leading)
        .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 9))
        .overlay(RoundedRectangle(cornerRadius: 9).stroke(Color.primary.opacity(0.08)))
    }

    private func metadata(_ label: String, _ value: String) -> some View {
        Text("\(L10n(label)): \(value)").font(.caption).foregroundStyle(.secondary).textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
    }

    private var filteredMemories: [MemoryItem] {
        memories.filter { memory in
            (selectedLayer == "all" || memory.ownerType == selectedLayer)
                && (includeRevoked || memory.revokedAt == nil)
                && (kind == "all" || memory.kind == kind)
                && (selectedTopic == "all" || memory.primaryTopic == selectedTopic)
                && (status == "all" || status == "current" && ["active", "candidate"].contains(memory.promotionStatus ?? "")
                    || memory.promotionStatus == status)
                && (query.isEmpty || "\(memory.content) \(memory.tags?.joined(separator: " ") ?? "") \(memory.ownerId)"
                    .localizedCaseInsensitiveContains(query))
        }
    }

    private var selectedMemoriesForMerge: [MemoryItem] {
        memories.filter { selectedForMerge.contains($0.id) }
    }

    private var canMerge: Bool {
        let selected = selectedMemoriesForMerge
        guard selected.count >= 2, let first = selected.first else { return false }
        return selected.allSatisfy { $0.ownerType == first.ownerType && $0.ownerId == first.ownerId }
    }

    private var scopeLayersWithContent: [MemoryScopeLayer] {
        let requested: [MemoryScopeLayer]
        switch scope {
        case .global: requested = MemoryScopeLayer.allCases
        case let .owner(type, _): requested = MemoryScopeLayer(rawValue: type).map { [$0] } ?? []
        }
        return requested.filter { !memories(in: $0).isEmpty }
    }

    private func memories(in layer: MemoryScopeLayer) -> [MemoryItem] {
        filteredMemories.filter { $0.ownerType == layer.rawValue }
    }

    private func memories(in layer: MemoryScopeLayer, origin: MemoryOriginLayer) -> [MemoryItem] {
        memories(in: layer).filter { MemoryOriginLayer.classify($0) == origin }
    }

    private var reloadKey: String {
        switch scope {
        case .global: return "global:\(includeRevoked):\(status):\(selectedTopic)"
        case let .owner(type, id): return "\(type):\(id):\(includeRevoked):\(status):\(selectedTopic)"
        }
    }

    private func load() async {
        isLoading = true
        defer { isLoading = false }
        switch scope {
        case .global:
            memories = await client.allMemories(includeRevoked: includeRevoked,
                                                status: status == "all" ? nil : status,
                                                primaryTopic: selectedTopic == "all" ? nil : selectedTopic) ?? memories
        case let .owner(type, id):
            memories = await client.memories(ownerType: type, ownerId: id, includeRevoked: includeRevoked,
                                             status: status == "all" ? nil : status,
                                             primaryTopic: selectedTopic == "all" ? nil : selectedTopic) ?? memories
        }
    }

    private func replace(_ updated: MemoryItem) {
        if let index = memories.firstIndex(where: { $0.id == updated.id }) { memories[index] = updated }
    }
}

struct MemoryReviewSheet: View {
    let memory: MemoryItem
    let onReview: (MemoryItem) -> Void
    @ObservedObject private var client = EntityAPIClient.shared
    @Environment(\.dismiss) private var dismiss
    @State private var content: String
    @State private var isSaving = false
    @State private var error: String?

    init(memory: MemoryItem, onReview: @escaping (MemoryItem) -> Void) {
        self.memory = memory
        self.onReview = onReview
        _content = State(initialValue: memory.content)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(L10n("Review extracted Memory")).font(.headline)
            Text(L10n("Confirm only durable information that should be recalled in future Sessions."))
                .font(.caption).foregroundStyle(.secondary)
            if let evidence = memory.structured?.extraction?.evidence {
                Text(evidence).font(WorkbenchTypography.font(for: .help)).foregroundStyle(.secondary).lineLimit(6)
            }
            TextEditor(text: $content).frame(minHeight: 130)
            Text("\(memory.sourceSessionId ?? "") · \(memory.ownerType) · #\(memory.sourceEventSeqs?.first ?? 0)")
                .font(.caption2).foregroundStyle(.tertiary)
            if let error, !error.isEmpty {
                Text(error).font(.caption).foregroundStyle(.red)
            }
            HStack {
                Button(L10n("Reject candidate"), role: .destructive) { Task { await review("reject") } }
                    .buttonStyle(.corptieAction)
                    .disabled(isSaving)
                Spacer()
                Button(L10n("Cancel")) { dismiss() }.buttonStyle(.corptieInline)
                Button(L10n("Confirm Memory")) { Task { await review("confirm") } }
                    .buttonStyle(.corptiePrimary)
                    .disabled(isSaving || content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(20)
        .frame(minWidth: 320, idealWidth: 520, maxWidth: 520)
        .interactiveDismissDisabled(isSaving)
    }

    private func review(_ action: String) async {
        isSaving = true
        error = nil
        defer { isSaving = false }
        guard let updated = await client.reviewMemory(
            memoryId: memory.id, action: action, content: content, expectedVersion: memory.version ?? 1
        ) else { error = client.errorMessage ?? L10n("Could not save memory."); return }
        onReview(updated)
        dismiss()
    }
}

struct MemoryCreationSheet: View {
    let scope: MemoryManagementView.Scope
    let onCreate: (MemoryItem) -> Void
    @ObservedObject private var client = EntityAPIClient.shared
    @Environment(\.dismiss) private var dismiss
    @State private var ownerType: String
    @State private var ownerId: String
    @State private var kind = "fact"
    @State private var content = ""
    @State private var tags = ""
    @State private var primaryTopic = "other"
    @State private var secondaryTopics = Set<String>()
    @State private var applicability = Set<String>()
    @State private var activePreference = false
    @State private var isSaving = false
    @State private var creationError: String?

    init(scope: MemoryManagementView.Scope, onCreate: @escaping (MemoryItem) -> Void) {
        self.scope = scope
        self.onCreate = onCreate
        switch scope {
        case .global:
            _ownerType = State(initialValue: "global")
            _ownerId = State(initialValue: "user:local")
        case let .owner(type, id):
            _ownerType = State(initialValue: type)
            _ownerId = State(initialValue: id)
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(L10n("Add structured Memory")).font(.headline)
            Text(L10n("Choose the scope where this memory should apply. Global memories follow you across Projects and Tasks."))
                .font(.caption).foregroundStyle(.secondary)

            Form {
                CorptiePicker(L10n("Memory layer"), selection: $ownerType) {
                    ForEach(MemoryScopeLayer.allCases, id: \.self) { layer in Text(layer.title).tag(layer.rawValue) }
                }
                .disabled(isFixedScope)

                if isFixedScope {
                    LabeledContent(L10n("Owner"), value: ownerLabel)
                } else {
                    CorptiePicker(L10n("Owner"), selection: $ownerId) {
                        ForEach(ownerOptions) { option in Text(option.label).tag(option.id) }
                    }
                }

                CorptiePicker(L10n("Kind"), selection: $kind) {
                    ForEach(["fact", "preference", "procedure", "skill", "dev_experience", "lesson", "feedback", "episodic"], id: \.self) {
                        Text($0).tag($0)
                    }
                }
                TextEditor(text: $content).frame(minHeight: 110)
                CorptiePicker("主题", selection: $primaryTopic) {
                    ForEach(MemoryTopicChoices.values) { topic in
                        Text(topic.title).tag(topic.id)
                    }
                }
                MemoryMultiChoiceMenu(title: "辅助主题", choices: MemoryTopicChoices.values,
                    excluded: primaryTopic, limit: 2, selection: $secondaryTopics)
                TextField("项目或技术关键词，逗号分隔", text: $tags)
                if ScopedMemoryPreference.isAvailable(ownerType: ownerType, kind: kind) {
                    ScopedMemoryPreferenceControls(contexts: $applicability, enabled: $activePreference)
                }
            }

            if let creationError { Text(creationError).foregroundStyle(.red) }
            HStack {
                Spacer()
                Button(L10n("Cancel")) { dismiss() }.buttonStyle(.corptieInline)
                Button(L10n("Keep Memory")) { Task { await create() } }
                    .buttonStyle(.corptiePrimary)
                    .keyboardShortcut(.defaultAction)
                    .disabled(!isValid || isSaving)
            }
        }
        .padding(20)
        .frame(minWidth: 320, idealWidth: 520, maxWidth: 520)
        .task { selectFirstOwnerIfNeeded() }
        .onChange(of: ownerType) { _, _ in
            ownerId = ""
            selectFirstOwnerIfNeeded()
        }
    }

    private var isFixedScope: Bool {
        if case .owner = scope { return true }
        return false
    }

    private var ownerOptions: [MemoryOwnerOption] {
        let options: [MemoryOwnerOption]
        switch ownerType {
        case "global": options = [MemoryOwnerOption(id: "user:local", label: L10n("You"))]
        case "task": options = client.tasks.compactMap {
            guard $0.logicalSessionId != nil else { return nil }
            return MemoryOwnerOption(id: $0.id, label: $0.title)
        }
        case "project": options = client.projects.map { MemoryOwnerOption(id: $0.id, label: $0.displayName) }
        default: options = client.roles.map { MemoryOwnerOption(id: $0.roleId, label: $0.name) }
        }
        return options.sorted { $0.label.localizedCaseInsensitiveCompare($1.label) == .orderedAscending }
    }

    private var ownerLabel: String {
        ownerOptions.first(where: { $0.id == ownerId })?.label ?? ownerId
    }

    private var isValid: Bool {
        !ownerId.isEmpty
            && !content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && (ownerType != "task" || sourceSessionId != nil)
    }

    private var sourceSessionId: String? {
        guard ownerType == "task" else { return nil }
        return client.tasks.first(where: { $0.id == ownerId })?.logicalSessionId
    }

    private func selectFirstOwnerIfNeeded() {
        guard ownerId.isEmpty else { return }
        ownerId = ownerOptions.first?.id ?? ""
    }

    private func create() async {
        isSaving = true
        creationError = nil
        defer { isSaving = false }
        let parsedTags = tags.split(separator: ",")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        let supportsPreference = ScopedMemoryPreference.isAvailable(ownerType: ownerType, kind: kind)
        let contexts = supportsPreference ? applicability : []
        if let created = await client.createMemory(
            ownerType: ownerType,
            ownerId: ownerId,
            kind: kind,
            content: content.trimmingCharacters(in: .whitespacesAndNewlines),
            tags: [], keywords: parsedTags, primaryTopic: primaryTopic,
            secondaryTopics: secondaryTopics.sorted(), appliesTo: contexts.sorted(),
            deliveryMode: ScopedMemoryPreference.deliveryMode(enabled: activePreference, contexts: contexts),
            sourceSessionId: sourceSessionId
        ) {
            onCreate(created)
            dismiss()
        } else { creationError = client.errorMessage ?? L10n("Could not save memory.") }
    }
}

private struct MemoryOwnerOption: Identifiable {
    let id: String
    let label: String
}

struct MemoryMergeSheet: View {
    let memories: [MemoryItem]
    let onMerge: (String) async -> Bool
    @Environment(\.dismiss) private var dismiss
    @State private var content = ""
    @State private var preparing = true
    @State private var isSaving = false
    @State private var mergeError: String?

    init(memories: [MemoryItem], onMerge: @escaping (String) async -> Bool) {
        self.memories = memories
        self.onMerge = onMerge

    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(L10n("Merge memories")).font(.headline)
            Text(L10n("The selected memories will be superseded. The merged memory keeps their source references and can be rolled back."))
                .font(.caption).foregroundStyle(.secondary)
            if preparing { ProgressView().controlSize(.small) }
            TextEditor(text: $content).frame(minHeight: 120)
            if let mergeError { Text(mergeError).foregroundStyle(.red) }
            HStack {
                Spacer()
                Button(L10n("Cancel")) { dismiss() }.buttonStyle(.corptieInline)
                Button(L10n("Merge")) {
                    Task {
                        isSaving = true
                        defer { isSaving = false }
                        if await onMerge(content.trimmingCharacters(in: .whitespacesAndNewlines)) { dismiss() }
                        else { mergeError = EntityAPIClient.shared.errorMessage ?? L10n("Could not save memory.") }
                    }
                }
                .buttonStyle(.corptiePrimary)
                .disabled(isSaving || preparing || content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(20)
        .frame(minWidth: 320, idealWidth: 520, maxWidth: 520)
        .task {
            let sources = memories
            let draft = await Task.detached(priority: .utility) { sources.map(\.content).joined(separator: "；") }.value
            guard !Task.isCancelled else { return }
            content = draft
            preparing = false
        }
    }
}

struct MemoryAuditSheet: View {
    let memory: MemoryItem
    let onRollback: (MemoryItem) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var entries: [MemoryAuditEntry] = []
    @State private var recalls: [MemoryRecallAudit] = []
    @State private var isLoading = true

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(L10n("Memory audit history")).font(.headline)
            Text(memory.content).foregroundStyle(.secondary).lineLimit(2)
            if isLoading {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                List(entries) { entry in
                    HStack(alignment: .top) {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(entry.action).font(.body.bold())
                            Text([entry.actorType, entry.actorId, entry.createdAt].compactMap { $0 }.joined(separator: " · "))
                                .font(.caption).foregroundStyle(.secondary)
                            if let reason = entry.reason { Text(reason).font(.caption2).foregroundStyle(.tertiary) }
                        }
                        Spacer()
                        if entry.action == "update" || entry.action == "revoke" || entry.action == "supersede" {
                            Button(L10n("Rollback")) {
                                Task {
                                    if let restored = await EntityAPIClient.shared.rollbackMemoryAudit(auditId: entry.id) {
                                        onRollback(restored)
                                        entries = await EntityAPIClient.shared.memoryAudit(memoryId: memory.id) ?? entries
                                    }
                                }
                            }
                            .buttonStyle(.corptieAction)
                        }
                    }
                }
                if !recalls.isEmpty {
                    Text(L10n("Recall history")).font(.subheadline.bold())
                    List(recalls) { recall in
                        HStack {
                            if let sessionId = recall.sessionId {
                                Button(sessionId) {
                                    AppTabRouter.shared.openSession(sessionId, source: .userSelection)
                                    dismiss()
                                }
                                .buttonStyle(.corptieLink)
                                .font(.caption.monospaced()).lineLimit(1)
                            }
                            Spacer()
                            Text(recall.injectionStatus ?? "not_recorded")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    .frame(minHeight: 100, maxHeight: 180)
                }
            }
        }
        .padding(20)
        .frame(width: 620, height: 460)
        .task {
            entries = await EntityAPIClient.shared.memoryAudit(memoryId: memory.id) ?? []
            recalls = await EntityAPIClient.shared.memoryRecalls(memoryId: memory.id) ?? []
            isLoading = false
        }
    }
}

struct MemoryTagEditor: View {
    let memory: MemoryItem
    let save: (String, [String], String?, [String], [String], String) async -> Bool
    @Environment(\.dismiss) private var dismiss
    @State private var text: String
    @State private var content: String
    @State private var primaryTopic: String
    @State private var secondaryTopics: Set<String>
    @State private var applicability: Set<String>
    @State private var activePreference: Bool
    @State private var isSaving = false
    @State private var saveError: String?
    @State private var discard = false

    init(memory: MemoryItem, save: @escaping (String, [String], String?, [String], [String], String) async -> Bool) {
        self.memory = memory
        self.save = save
        _text = State(initialValue: memory.keywords?.joined(separator: ", ") ?? "")
        _content = State(initialValue: memory.content)
        _primaryTopic = State(initialValue: memory.primaryTopic ?? "other")
        _secondaryTopics = State(initialValue: Set(memory.secondaryTopics ?? []))
        _applicability = State(initialValue: Set(memory.appliesTo ?? []))
        _activePreference = State(initialValue: memory.deliveryMode == "applicable_preference")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(L10n("Edit Memory")).font(.headline)
            TextEditor(text: $content).frame(minHeight: 100)
            CorptiePicker("主题", selection: $primaryTopic) {
                ForEach(MemoryTopicChoices.values) { topic in Text(topic.title).tag(topic.id) }
            }
            MemoryMultiChoiceMenu(title: "辅助主题", choices: MemoryTopicChoices.values,
                excluded: primaryTopic, limit: 2, selection: $secondaryTopics)
            TextField("项目或技术关键词，逗号分隔", text: $text)
            if ScopedMemoryPreference.isAvailable(ownerType: memory.ownerType, kind: memory.kind) {
                ScopedMemoryPreferenceControls(contexts: $applicability, enabled: $activePreference)
            }
            HStack {
                Spacer()
                Button(L10n("Cancel")) { if hasChanges { discard = true } else { dismiss() } }
                    .buttonStyle(.corptieInline)
                Button(L10n("Save")) {
                    let tags = text.split(separator: ",").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
                    let contexts = applicability.sorted()
                    let mode = ScopedMemoryPreference.deliveryMode(enabled: activePreference, contexts: applicability)
                    Task {
                        isSaving = true
                        saveError = nil
                        defer { isSaving = false }
                        if await save(content.trimmingCharacters(in: .whitespacesAndNewlines),
                            tags, primaryTopic, secondaryTopics.sorted(), contexts, mode) { dismiss() }
                        else { saveError = EntityAPIClient.shared.errorMessage ?? L10n("Could not save memory.") }
                    }
                }.buttonStyle(.corptiePrimary).keyboardShortcut(.defaultAction)
                    .disabled(content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            if isSaving { ProgressView().controlSize(.small) }
            if let saveError { Text(saveError).foregroundStyle(.red).font(WorkbenchTypography.font(for: .help)) }
        }.padding(20).frame(minWidth: 320, idealWidth: 420, maxWidth: 520)
            .disabled(isSaving).interactiveDismissDisabled(isSaving || hasChanges)
            .alert(L10n("Discard unsaved changes?"), isPresented: $discard) {
                Button(L10n("Discard"), role: .destructive) { dismiss() }
                Button(L10n("Cancel"), role: .cancel) { }
            }
    }
    private var hasChanges: Bool {
        content != memory.content || text != (memory.keywords ?? []).joined(separator: ", ")
            || primaryTopic != (memory.primaryTopic ?? "other")
            || secondaryTopics != Set(memory.secondaryTopics ?? [])
            || applicability != Set(memory.appliesTo ?? [])
            || activePreference != (memory.deliveryMode == "applicable_preference")
    }

}

struct SessionMemoryDiagnosticsView: View {
    let session: TaskSession
    @State private var hits: [MemoryRecallEntry] = []
    @State private var loadFailed = false
    @State private var isExpanded = false
    @State private var isLoading = false

    var body: some View {
        ConversationDetailDisclosure(isExpanded: $isExpanded, header: {
            Label(L10n("Memory Hit"), systemImage: "brain.head.profile")
                .font(.system(size: 10, weight: .semibold)).foregroundStyle(.tertiary)
            if !hits.isEmpty {
                Text("\(hits.count)").font(.caption2.monospacedDigit()).foregroundStyle(.tertiary)
            }
        }, content: {
            Button { Task { await reloadHits() } } label: {
                Label(L10n("Refresh Memory hits"), systemImage: "arrow.clockwise")
            }
            .buttonStyle(.corptieLink)
            .disabled(isLoading)
            if isLoading {
                ProgressView().controlSize(.small)
            } else if loadFailed {
                Text(L10n("Could not load Memory hits."))
                    .font(.caption).foregroundStyle(.red)
            } else if hits.isEmpty {
                Text(L10n("No Memory hits recorded for this Session."))
                    .font(.caption).foregroundStyle(.tertiary)
            } else {
                LazyVStack(alignment: .leading, spacing: 6) {
                    ForEach(hits) { entry in
                        HStack(alignment: .top, spacing: 6) {
                            Image(systemName: "checkmark.circle")
                                .foregroundStyle(.green)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(entry.content ?? entry.id)
                                    .font(.caption).lineLimit(4).textSelection(.enabled)
                                HStack(spacing: 4) {
                                    Text(entry.kind ?? L10n("Memory unavailable"))
                                    if let topic = entry.primaryTopic { Text("· \(MemoryTopicChoices.title(topic))") }
                                    if let ownerType = entry.ownerType { Text("· \(ownerType)") }
                                    if let lastHit = entry.lastHitAt { Text("· \(lastHit)") }
                                    if let reason = entry.hitReason { Text("· \(reason)") }
                                    if !entry.snapshotAtRecall {
                                        Text("· \(L10n("Current content; historical snapshot unavailable"))")
                                    }
                                }
                                .font(.caption2).foregroundStyle(.tertiary)
                            }
                        }
                    }
                }
            }
        })
        .task(id: "\(session.id):\(isExpanded)") {
            guard isExpanded else { return }
            await reloadHits()
        }
    }

    private func reloadHits() async {
        isLoading = true
        defer { isLoading = false }
        let loaded = await EntityAPIClient.shared.memoryHits(sessionId: session.id)
        hits = loaded ?? []
        loadFailed = loaded == nil
    }
}

@MainActor
enum MemoryPresentationLabels {
    static func kind(_ value: String) -> String {
        L10n(["skill": "技能", "procedure": "操作方法", "dev_experience": "开发经验", "fact": "事实",
              "lesson": "经验教训", "preference": "偏好", "feedback": "反馈", "episodic": "经历"][value] ?? value)
    }
    static func status(_ value: String) -> String {
        L10n(["active": "已生效", "candidate": "待审核", "superseded": "已替换",
              "promoted_to_skill": "已转为技能", "archived": "已归档", "rolled_back": "已回退"][value] ?? value)
    }
    static func recallState(_ memory: MemoryItem) -> String {
        let origin = MemoryOriginLayer.classify(memory)
        if origin == .inactive { return L10n("未生效") }
        if origin == .agentCandidate { return L10n("待审核 · 尚未生效") }
        return status(memory.promotionStatus ?? "active")
    }
}
