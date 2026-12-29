import SwiftUI
import CorptieClientCore
import CorptieConversation

extension Notification.Name {
    static let executionChecklistAssignmentChanged = Notification.Name("executionChecklistAssignmentChanged")
    static let executionChecklistChanged = Notification.Name("executionChecklistChanged")
}

@MainActor
private func desktopExecutionChecklist(_ id: String) async throws -> (api: ClientExecutionChecklistAPI, owner: String) {
    let route = try await DesktopSessionSync.route(id)
    return (ClientExecutionChecklistAPI(transport: route.transport, route: .pairedDevice), route.owner)
}

/// Prepared when message data changes, never while scrolling or expanding.
struct ConversationChecklistDockProjection {
    var timelineRows: [AppKitChatTimelineRow] = []
    var deliveries: [ChecklistDelivery] = []
    var deliveryPlans: [String: ConversationExecutionPlan] = [:]
    private var deliverySourceIndices: [Int] = []
    var checklist: ConversationExecutionPlan?
    var latestChecklist: ConversationExecutionPlan?
    var timelineIndexByRowID: [String: Int] = [:]
    var disclosureRowIndices: [String: Int] = [:]
    private var timelineSourceIndices: [Int] = []
    private(set) var changedOnlyStreamingTail = false

    /// Only structural inputs and committed checklist revisions invalidate indices.
    /// Refresh row values even when structure is reusable: text may have streamed.
    @discardableResult
    mutating func update(rows: [AppKitChatTimelineRow], previousRows: [AppKitChatTimelineRow]) -> Bool {
        var onlyTail = rows.last?.nativeStyle == .agent && previousRows.last?.nativeStyle == .agent
            && (rows.last?.isStreamingReply == true || previousRows.last?.isStreamingReply == true)
            && timelineRows.last?.id == rows.last?.id && !rows.isEmpty
        let sameStructure = rows.count == previousRows.count && zip(previousRows, rows).allSatisfy { old, next in
            if onlyTail, next.id != rows.last?.id {
                onlyTail = old.contentRevision == next.contentRevision && old.isExpanded == next.isExpanded
                    && old.phaseButtonLabel == next.phaseButtonLabel && old.replyIdentity == next.replyIdentity
                    && old.isStreamingReply == next.isStreamingReply && old.showsReplyActions == next.showsReplyActions
            }
            return old.id == next.id && old.coordinationEvent == next.coordinationEvent && old.expandableTurnId == next.expandableTurnId
                && old.executionPlan?.planId == next.executionPlan?.planId
                && old.executionPlan?.revision == next.executionPlan?.revision
                && old.executionPlan?.logicalSessionId == next.executionPlan?.logicalSessionId
                && old.executionPlan?.workerSessionId == next.executionPlan?.workerSessionId
                && old.executionPlan?.closed == next.executionPlan?.closed
        }
        guard sameStructure else {
            self = Self(rows: rows)
            return true
        }
        changedOnlyStreamingTail = onlyTail
        timelineRows = timelineSourceIndices.map { rows[$0] }
        deliveries = deliverySourceIndices.map { ChecklistDelivery(row: rows[$0]) }
        return false
    }

    init(rows: [AppKitChatTimelineRow]) {
        timelineRows.reserveCapacity(rows.count)
        var deliveryIDs = Set<String>()
        for (index, row) in rows.enumerated() {
            if row.coordinationEvent?.kind == "failure" { continue }
            if row.coordinationEvent?.kind == "delivery" {
                if deliveryIDs.insert(row.id).inserted {
                    deliveries.append(ChecklistDelivery(row: row))
                    deliverySourceIndices.append(index)
                }
                continue
            }
            if let plan = row.executionPlan, plan.isExecutionChecklist,
               plan.revision >= (deliveryPlans[plan.planId]?.revision ?? 0) {
                deliveryPlans[plan.planId] = plan
            }
            if let turnID = row.expandableTurnId, disclosureRowIndices[turnID] == nil {
                disclosureRowIndices[turnID] = index
            }
            if let plan = row.executionPlan, plan.isExecutionChecklist,
               plan.revision > (latestChecklist?.revision ?? -1) { latestChecklist = plan }
            if let plan = row.executionPlan, plan.isExecutionChecklist, plan.closed != true {
                checklist = plan
            } else {
                timelineIndexByRowID[row.id] = timelineRows.count
                timelineRows.append(row)
                timelineSourceIndices.append(index)
            }
        }
    }
}

/// One generation owns both the indicator gate and the native height envelope.
/// Interrupted SwiftUI animations still call completion; they must not reopen it.
struct ChecklistDisclosureVisibility {
    private var generation = UUID()
    private var presented = false
    private(set) var settled = false
    private(set) var retainsExpandedEnvelope = false

    func allowsIndicators(expanded: Bool) -> Bool { presented && settled && expanded }

    mutating func begin(animated: Bool) -> UUID {
        generation = UUID()
        settled = !animated
        retainsExpandedEnvelope = animated
        return generation
    }

    mutating func complete(_ token: UUID) {
        guard presented, generation == token else { return }
        settled = true
        retainsExpandedEnvelope = false
    }

    mutating func setPresented(_ value: Bool) {
        generation = UUID()
        presented = value
        settled = value
        retainsExpandedEnvelope = false
    }

    mutating func settleImmediately() {
        generation = UUID()
        settled = presented
        retainsExpandedEnvelope = false
    }
}

/// A sibling of the message scroller, so reading history cannot hide it.
struct PinnedExecutionChecklistCard: View {
    let plan: ConversationExecutionPlan
    var deliveryControl: AnyView? = nil
    var jumpControl: AnyView? = nil
    var active = true
    @State private var width: CGFloat = 300
    @State private var expanded = false
    @State private var disclosureVisibility = ChecklistDisclosureVisibility()
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    static func height(plan: ConversationExecutionPlan, width: CGFloat, expanded: Bool) -> CGFloat {
        guard expanded else { return 36 }
        let contentWidth = width - 20
        let full = NativePlanChecklistHeightCache.shared.height(of: plan, width: contentWidth, expanded: true)
        let oldDisclosure: CGFloat = plan.closed != true && plan.steps.count > TaskExecutionChecklist.columns(for: contentWidth) * 2 ? 24 : 0
        return min(280, full - oldDisclosure + 16)
    }

    var body: some View {
        let allowsIndicator = active && disclosureVisibility.allowsIndicators(expanded: expanded)
        let expandedHeight = expanded || disclosureVisibility.retainsExpandedEnvelope
            ? Self.height(plan: plan, width: width, expanded: true) : 36
        ScrollView(.vertical) {
            if plan.isExecutionChecklist {
                DesktopExecutionChecklistContent(plan: plan, workerSessionID: plan.workerSessionId, columns: TaskExecutionChecklist.columns(for: width - 20),
                    isExpanded: expanded, onToggleExpansion: toggleExpansion, compact: true, deliveryControl: deliveryControl)
                    .padding(.horizontal, 10).padding(.vertical, 8)
                    // Probe the floating card's own scroll content, never the
                    // transcript or Detail rail. Use the exact Project navigation
                    // drawing/fading policy used by ConsoleFlatSessionList.
                    .background(ConsoleOverlayScroller(usesProjectStyle: true, allowsVerticalIndicator: allowsIndicator))
            }
        }
        // SwiftUI and the native configuration receive the same gate, including
        // first layout; neither can reopen it during disclosure animation.
        .scrollDisabled(!expanded)
        .scrollIndicators(allowsIndicator ? .automatic : .hidden)
        .frame(height: expanded ? expandedHeight : 36)
        .frame(maxWidth: 780)
        .onGeometryChange(for: CGFloat.self) { max(148, $0.size.width) } action: { width = $0 }
        .platformGlassSurface(in: RoundedRectangle(cornerRadius: 14, style: .continuous), variant: .regular)
        .overlay(alignment: .top) {
            if let jumpControl {
                jumpControl.offset(y: -(ConversationJumpToLatestButton.standardDiameter + 8))
            }
        }
        .animation(disclosureAnimation, value: expanded)
        // Native ideal size changes only at expansion start / collapse end.
        // The interpolated card stays bottom-aligned inside that safe envelope.
        .frame(height: expandedHeight, alignment: .bottom)
        // Keep the native envelope discrete even though the disclosure uses an
        // explicit completion transaction. Only the inner card animates above.
        .transaction { $0.animation = nil }
        .frame(maxWidth: .infinity, alignment: .leading)
        .onAppear { disclosureVisibility.setPresented(active) }
        .onDisappear { disclosureVisibility.setPresented(false) }
        .onChange(of: active) { _, active in disclosureVisibility.setPresented(active) }
        .onChange(of: reduceMotion) { _, reduced in
            if reduced { disclosureVisibility.settleImmediately() }
        }
        .accessibilityIdentifier("conversation.pinned-execution-checklist")
    }

    private var disclosureAnimation: Animation? {
        reduceMotion ? nil : TaskExecutionChecklist.disclosureAnimation
    }

    private func toggleExpansion() {
        guard active else { return }
        // Close the gate outside the animation transaction, including collapse.
        let token = disclosureVisibility.begin(animated: !reduceMotion)
        withAnimation(disclosureAnimation, completionCriteria: .removed) {
            expanded.toggle()
        } completion: {
            disclosureVisibility.complete(token)
        }
    }
}

/// Independent Detail module. It observes only its logical session's committed checklist
/// changes, never token streams or the complete global entity collection.
struct TaskExecutionChecklistDetailCard: View {
    let logicalSessionID: String
    let workerSessionID: String?
    let width: CGFloat
    var active = true
    var readOnly = false
    @State private var plan: ConversationExecutionPlan?
    @State private var writesAllowed = false
    @State private var error: String?
    @State private var refreshTask: Task<Void, Never>?
    @State private var requestGeneration = UUID()
    var body: some View {
        ConversationDetailChecklist(plan: plan, failed: error != nil, retry: refresh) { plan in
            DesktopExecutionChecklistContent(plan: plan, workerSessionID: workerSessionID, columns: TaskExecutionChecklist.columns(for: width),
                canEdit: !readOnly && writesAllowed && plan.logicalSessionId == (ClientWorkspaceScope.parse(logicalSessionID)?.resource ?? logicalSessionID),
                compact: true, observesAssignments: false, target: logicalSessionID)
        }
        .task(id: active ? logicalSessionID : nil) {
            requestGeneration = UUID()
            refreshTask?.cancel()
            writesAllowed = false
            guard active else { return }
            plan = nil
            error = nil
            await load()
        }
        .onReceive(NotificationCenter.default.publisher(for: .executionChecklistChanged).whilePresented(active)) { event in
            guard active, let target = event.object as? String, target == logicalSessionID || target == workerSessionID else { return }
            guard let next = event.userInfo?["checklist"] as? ConversationExecutionPlan,
                  next.logicalSessionId == logicalSessionID else { refresh(); return }
            if next.revision >= (plan?.revision ?? 0) { plan = next }
        }
        .onReceive(NotificationCenter.default.publisher(for: .executionChecklistAssignmentChanged).whilePresented(active)) { event in
            guard active, let target = event.object as? String, target == logicalSessionID || target == workerSessionID,
                  plan?.steps.contains(where: { $0.assignment != nil }) == true else { return }
            refresh()
        }
        .onDisappear { requestGeneration = UUID(); refreshTask?.cancel() }
    }
    private func refresh() {
        refreshTask?.cancel()
        refreshTask = Task { await load() }
    }
    private func load() async {
        let generation = requestGeneration
        do {
            let route = try await desktopExecutionChecklist(logicalSessionID)
            let response = try await route.api.read(logicalSessionID: route.owner)
            guard !Task.isCancelled, generation == requestGeneration else { return }
            if response.checklist == nil || (response.checklist?.revision ?? 0) >= (plan?.revision ?? 0) { plan = response.checklist }
            writesAllowed = response.writesAllowed == true
            error = nil
        } catch {
            guard !Task.isCancelled, generation == requestGeneration else { return }
            writesAllowed = false
            if let failure = error as? ClientServiceFailure, [401, 403, 404].contains(failure.statusCode) { plan = nil }
            self.error = error.localizedDescription
        }
    }
}

struct DesktopExecutionChecklistContent: View {
    let plan: ConversationExecutionPlan
    let workerSessionID: String?
    let columns: Int
    var maximumScrollHeight: CGFloat?
    var canEdit = true
    var isExpanded: Bool? = nil
    var onToggleExpansion: (() -> Void)? = nil
    var compact = false
    var deliveryControl: AnyView? = nil
    var observesAssignments = true
    var target: String? = nil
    @State private var assignmentRefresh: Task<Void, Never>?
    @State private var savedPlan: ConversationExecutionPlan?
    var body: some View {
        if let maximumScrollHeight {
            ScrollView { checklist }
                .frame(height: min(maximumScrollHeight, NativePlanChecklistHeightCache.shared.taskHeight(
                    of: currentPlan, columns: columns, expanded: true)))
        } else { checklist }
    }
    private var checklist: some View {
        TaskExecutionChecklist(plan: currentPlan, columns: columns,
                               canEdit: canEdit && currentPlan.closed != true && currentPlan.logicalSessionId?.isEmpty == false,
                               headerAccessory: deliveryControl,
                               isExpanded: isExpanded, onToggleExpansion: onToggleExpansion,
                               compactSummary: compact ? NativePlanChecklistHeightCache.shared.summary(of: currentPlan, columns: columns) : nil, openAssignment: { assignment in
                                   guard let childSessionID = assignment.destinationSessionID else { return }
                                   let scope = target.flatMap { ClientWorkspaceScope.parse($0)?.scope }
                                   AppTabRouter.shared.openSession(scope?.scopedID(childSessionID) ?? childSessionID, source: .userSelection)
                               }) { command in
            guard canEdit, currentPlan.closed != true, command.planId == currentPlan.planId else {
                throw ClientConnectionError.invalidResponse
            }
            do {
                guard let owner = currentPlan.logicalSessionId else { throw ClientConnectionError.invalidResponse }
                let route = try await desktopExecutionChecklist(target ?? owner)
                guard route.owner == owner else { throw ClientConnectionError.outsideEndpoint }
                let response = try await route.api.update(logicalSessionID: owner, command: command)
                accept(response.checklist)
                if command.action == "close", let next = response.checklist {
                    NotificationCenter.default.post(name: .executionChecklistChanged, object: target ?? next.logicalSessionId,
                        userInfo: ["checklist": next])
                }
            } catch let failure as ClientServiceFailure where failure.statusCode == 409 {
                await loadAssignments()
                throw failure
            }
        }
        .id(plan.planId)
        .onChange(of: plan.planId) { _, _ in assignmentRefresh?.cancel(); savedPlan = nil }
        .onChange(of: plan.logicalSessionId) { _, _ in assignmentRefresh?.cancel(); savedPlan = nil }
        .onChange(of: plan.revision) { _, _ in accept(plan) }
        .task(id: plan.revision) {
            if observesAssignments && plan.steps.contains(where: { $0.assignment != nil }) { await loadAssignments() }
        }
        .onReceive(NotificationCenter.default.publisher(for: .executionChecklistAssignmentChanged).whilePresented(observesAssignments)) { event in
            guard observesAssignments, let target = event.object as? String,
                  target == (self.target ?? plan.logicalSessionId) || target == workerSessionID,
                  currentPlan.steps.contains(where: { $0.assignment != nil }) else { return }
            assignmentRefresh?.cancel()
            assignmentRefresh = Task { await loadAssignments() }
        }
        .onDisappear { assignmentRefresh?.cancel() }
    }
    private func loadAssignments() async {
        guard let owner = currentPlan.logicalSessionId, !owner.isEmpty else { return }
        if let route = try? await desktopExecutionChecklist(target ?? owner), route.owner == owner,
           let response = try? await route.api.read(logicalSessionID: owner, planID: currentPlan.planId),
           !Task.isCancelled {
            accept(response.checklist)
        }
    }
    private var currentPlan: ConversationExecutionPlan {
        guard let savedPlan, savedPlan.logicalSessionId == plan.logicalSessionId, savedPlan.planId == plan.planId, savedPlan.revision >= plan.revision else { return plan }
        return savedPlan
    }
    private func accept(_ next: ConversationExecutionPlan?) {
        guard let next, next.logicalSessionId == plan.logicalSessionId, next.planId == plan.planId, next.revision >= currentPlan.revision else { return }
        savedPlan = next
    }
}
