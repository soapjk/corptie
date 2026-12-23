import SwiftUI
import CorptieClientCore

/// The exact same content in Detail and Timeline; containers supply width and
/// commands, never independent fonts, markers or row styling.
public struct TaskExecutionChecklist: View {
    @Environment(\.conversationStrings) private var strings
    public let plan: ConversationExecutionPlan
    private let columns: Int
    public var canEdit: Bool
    public var headerAccessory: AnyView?
    public var isExpanded: Bool?
    public var onToggleExpansion: (() -> Void)?
    public var compactSummary: String?
    public var openAssignment: ((ConversationExecutionPlan.Assignment) -> Void)?
    public var submit: (ExecutionChecklistCommand) async throws -> Void
    @State private var showsAll = false
    @State private var editor: Editor?
    @State private var pendingRemoval: ConversationExecutionPlan.Step?
    @State private var verificationItemID: String?
    @State private var busy = false
    @State private var error: String?

    private struct Editor: Identifiable {
        let id = UUID()
        let itemID: String?
        var text: String
        var condition: String
    }
    public init(plan: ConversationExecutionPlan, width: CGFloat, canEdit: Bool = true, headerAccessory: AnyView? = nil,
                isExpanded: Bool? = nil, onToggleExpansion: (() -> Void)? = nil, compactSummary: String? = nil, openAssignment: ((ConversationExecutionPlan.Assignment) -> Void)? = nil, submit: @escaping (ExecutionChecklistCommand) async throws -> Void) {
        self.init(plan: plan, columns: Self.columns(for: width), canEdit: canEdit, headerAccessory: headerAccessory,
                  isExpanded: isExpanded, onToggleExpansion: onToggleExpansion, compactSummary: compactSummary,
                  openAssignment: openAssignment, submit: submit)
    }
    public init(plan: ConversationExecutionPlan, columns: Int, canEdit: Bool = true, headerAccessory: AnyView? = nil,
                isExpanded: Bool? = nil, onToggleExpansion: (() -> Void)? = nil, compactSummary: String? = nil, openAssignment: ((ConversationExecutionPlan.Assignment) -> Void)? = nil, submit: @escaping (ExecutionChecklistCommand) async throws -> Void) {
        self.plan = plan; self.columns = max(1, min(3, columns)); self.canEdit = canEdit; self.submit = submit
        self.headerAccessory = headerAccessory
        self.isExpanded = isExpanded; self.onToggleExpansion = onToggleExpansion; self.openAssignment = openAssignment; self.compactSummary = compactSummary
    }
    public static func columns(for width: CGFloat) -> Int { max(1, min(3, Int((width + 12) / 252))) }
    public static func previewHeight(plan: ConversationExecutionPlan, width: CGFloat) -> CGFloat {
        heights(plan: plan, width: width).collapsed
    }
    /// Prepare both extents when the plan/width changes, before a disclosure
    /// click. No text measurement or full-list rendering is needed to expand.
    public static func heights(plan: ConversationExecutionPlan, width: CGFloat) -> (collapsed: CGFloat, expanded: CGFloat) {
        heights(plan: plan, columns: columns(for: width))
    }
    public static func heights(plan: ConversationExecutionPlan, columns: Int) -> (collapsed: CGFloat, expanded: CGFloat) {
        let columns = max(1, min(3, columns))
        var full: CGFloat = 0, preview: CGFloat = 0, row = 0
        for first in stride(from: 0, to: plan.steps.count, by: columns) {
            var height: CGFloat = 20
            for index in first..<min(first + columns, plan.steps.count) {
                height = max(height, itemHeight(plan.steps[index]))
            }
            full += height + (row > 0 ? 4 : 0)
            if row < 2 { preview += height + (row > 0 ? 4 : 0) }
            row += 1
        }
        let chrome: CGFloat = 20 + 16 + 12 + (plan.continuation == nil ? 0 : 32) + (plan.closed != true && plan.steps.count > columns * 2 ? 24 : 0)
        if plan.closed == true { return (20, chrome + max(20, full)) }
        return (chrome + max(20, preview), chrome + max(20, full))
    }
    private static func itemHeight(_ item: ConversationExecutionPlan.Step) -> CGFloat {
        (item.verification != nil || item.reason?.isEmpty == false ? 34 : 20) + (item.assignment == nil ? 0 : 14)
    }
    private var isCompact: Bool { compactSummary != nil }
    private var isClosed: Bool { plan.closed == true }
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private var expanded: Bool { isExpanded ?? showsAll }
    private var grid: [GridItem] { Array(repeating: GridItem(.flexible(), spacing: 12, alignment: .topLeading), count: columns) }
    private var completed: Int { plan.completedCount ?? 0 }
    public var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Label(heading,
                      systemImage: "list.bullet.clipboard")
                    .font(.system(size: 12, weight: .semibold)).lineLimit(1)
                    .help(heading)
                    .frame(maxWidth: isCompact ? .infinity : nil, alignment: .leading)
                Spacer(minLength: 0)
                headerAccessory
                Text(isCompact ? "\(completed)/\(plan.steps.count)" : strings.format("已完成 %lld/%lld", completed, plan.steps.count))
                    .font(.system(size: 11)).foregroundStyle(.secondary).fixedSize()
                if !isClosed && canEdit && (!isCompact || expanded) {
                    Button { editor = Editor(itemID: nil, text: "", condition: "") } label: { Image(systemName: "plus") }
                        .help(Text("添加事项", bundle: .module)).accessibilityLabel(Text("添加事项", bundle: .module))
                }
                if isCompact {
                    Button {
                        if let onToggleExpansion { onToggleExpansion() } else { showsAll.toggle() }
                    } label: {
                        Image(systemName: "chevron.right")
                            .rotationEffect(.degrees(expanded ? 90 : 0))
                            .animation(reduceMotion ? nil : .easeInOut(duration: 0.2), value: expanded)
                            .frame(width: 18, height: 20).contentShape(Rectangle())
                    }
                    .accessibilityIdentifier("task-execution-checklist.disclosure")
                    .accessibilityLabel(expanded ? strings("收起清单") : strings("展开清单"))
                    .help(expanded ? strings("收起清单") : strings("展开清单"))
                } else if isClosed {
                    Button(expanded ? strings("收起") : strings("查看")) {
                        if let onToggleExpansion { onToggleExpansion() } else { showsAll.toggle() }
                    }.font(.system(size: 11))
                }
                if !isClosed && canEdit {
                    if let state = plan.continuation, state.canPause || state.canResume {
                        Button {
                            send(.init(action: state.canResume ? "resume" : "pause", planID: plan.planId, revision: plan.revision))
                        } label: {
                            Label {
                                Text(state.canResume ? "继续" : "暂停", bundle: .module)
                            } icon: {
                                Image(systemName: state.canResume ? "play.fill" : "pause.fill")
                            }
                            .labelStyle(.titleAndIcon)
                            .fixedSize()
                        }
                        .buttonStyle(.corptieAction)
                        .controlSize(.small)
                        .font(.caption)
                        .disabled(busy)
                    }
                    Button { send(.init(action: "close", planID: plan.planId, revision: plan.revision)) } label: {
                        Image(systemName: "xmark").frame(width: 18, height: 20).contentShape(Rectangle())
                    }
                    .help(Text("关闭本批清单，继续执行", bundle: .module)).accessibilityLabel(Text("关闭本批清单", bundle: .module))
                    .accessibilityIdentifier("task-execution-checklist.close")
                }
            }
            .frame(height: 20)
            if (!isCompact || expanded), let state = plan.continuation {
                Group {
                    if let reason = state.reason { Text(reason) }
                    else { Text(LocalizedStringKey(state.statusTitle), bundle: .module) }
                }.font(.caption2).foregroundStyle(.secondary)
                    .lineLimit(2).frame(maxWidth: .infinity, alignment: .leading)
            }
            if (!isClosed && !isCompact) || expanded {
                if plan.steps.isEmpty {
                    Text("暂无事项", bundle: .module).font(.system(size: 12)).foregroundStyle(.secondary).frame(height: 20)
                } else {
                    LazyVGrid(columns: grid, alignment: .leading, spacing: 4) {
                        // Collapsed cards instantiate only their visible prefix;
                        // expansion reveals the remaining items inside this card.
                        ForEach(plan.steps.prefix(expanded ? plan.steps.count : columns * 2)) { item in itemRow(item) }
                    }
                }
                if !isCompact && !isClosed && plan.steps.count > columns * 2 {
                    Button(expanded ? strings("收起") : strings.format("展开全部 %lld 项", plan.steps.count)) {
                        if let onToggleExpansion { onToggleExpansion() } else { showsAll.toggle() }
                    }
                    .font(.system(size: 11)).frame(height: 18)
                    .accessibilityIdentifier("task-execution-checklist.disclosure")
                    .accessibilityValue(expanded ? strings("已展开") : strings("已收起"))
                }
                HStack(spacing: 6) {
                    if let error {
                        Text(strings.format("保存失败：%@", error)).foregroundStyle(.red).help(error)
                    } else { Text(stateLabel).foregroundStyle(.secondary) }
                    if busy { Text("正在保存…", bundle: .module).foregroundStyle(.secondary) }
                }.font(.system(size: 10)).lineLimit(1).frame(height: 16)
            }
        }
        .font(.system(size: 12))
        .buttonStyle(.corptieInline)
        .disabled(busy)
        .sheet(item: $editor) { entry in
            ChecklistEditor(entryText: entry.text, entryCondition: entry.condition) { title, condition in
                send(.init(action: entry.itemID == nil ? "add" : "edit", planID: plan.planId, revision: plan.revision,
                           itemID: entry.itemID, text: title, condition: condition))
                editor = nil
            }
        }
        .confirmationDialog(strings("删除此事项？进行中的操作可能仍在执行。"), isPresented: Binding(
            get: { pendingRemoval != nil }, set: { if !$0 { pendingRemoval = nil } })) {
            if let item = pendingRemoval {
                if item.assignment != nil {
                    Button(strings("解除子会话关联")) { send(.init(action: "unassign", planID: plan.planId, revision: plan.revision, itemID: item.stepId)) }
                }
                Button(strings("删除事项"), role: .destructive) { send(.init(action: "remove", planID: plan.planId, revision: plan.revision, itemID: item.stepId)); pendingRemoval = nil }
            }
            Button(strings("取消"), role: .cancel) { pendingRemoval = nil }
        }
        .accessibilityIdentifier("task-execution-checklist")
    }
    private var heading: String {
        if isCompact && !expanded {
            if let error { return strings.format("保存失败：%@", error) }
            return compactSummary ?? strings("执行清单")
        }
        return isClosed ? strings("执行清单 · 已关闭") : strings("执行清单")
    }
    private var stateLabel: String {
        if isClosed { return strings("本批清单已关闭") }
        if !plan.steps.isEmpty && completed == plan.steps.count {
            return strings("本批清单已完成")
        }
        return strings("事项进度")
    }
    private func itemRow(_ item: ConversationExecutionPlan.Step) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Button {
                send(.init(action: "status", planID: plan.planId, revision: plan.revision, itemID: item.stepId,
                           status: item.status == "completed" ? "pending" : "completed"))
            } label: {
                Text(Image(systemName: symbol(item.status))).font(.system(size: 12))
                    .foregroundStyle(item.status == "completed" ? Color.green : item.status == "blocked" ? .orange : .secondary)
                    .frame(width: 16, height: 20).contentShape(Rectangle())
            }
            .disabled(!canEdit || isClosed || item.verification != nil)
            .accessibilityHidden(item.verification != nil)
            .accessibilityLabel(strings.format(item.status == "completed" ? "撤销完成：%@" : "标记完成：%@", item.text))
            VStack(alignment: .leading, spacing: 2) {
                Text("\(item.ordinal + 1). \(item.text)")
                    .font(.system(size: 12)).lineLimit(1)
                    .foregroundStyle(item.status == "completed" ? .secondary : .primary)
                if let assignment = item.assignment {
                    Button {
                        openAssignment?(assignment)
                    } label: {
                        Text("↳ \(assignment.title ?? strings("子会话")) · \(assignmentLabel(assignment.status))")
                            .font(.system(size: 10)).foregroundStyle(.secondary).lineLimit(1)
                    }
                    .disabled(assignment.destinationSessionID == nil || openAssignment == nil)
                    .help(assignment.reason ?? assignment.title ?? strings("子会话"))
                }
                if let verification = item.verification {
                    Button {
                        verificationItemID = item.stepId
                    } label: {
                        HStack(spacing: 3) {
                            Text(LocalizedStringKey(verification.statusTitle), bundle: .module)
                            Image(systemName: "chevron.forward")
                        }
                        .font(.caption2)
                    }
                    .buttonStyle(.corptieInline)
                    .conversationCard(isPresented: Binding(
                        get: { verificationItemID == item.stepId },
                        set: { if !$0 && verificationItemID == item.stepId { verificationItemID = nil } }
                    )) {
                        ScrollView {
                            VStack(alignment: .leading, spacing: 6) {
                                Text(item.text).font(.headline)
                                Text(LocalizedStringKey(verification.statusTitle), bundle: .module)
                                if let title = verification.developerTitle { Text(title).font(.subheadline) }
                                if let candidate = verification.candidateLabel { Text(candidate).font(.caption.monospaced()) }
                                if let evidence = verification.evidence { Text(evidence).textSelection(.enabled) }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(12)
                        }
                        .frame(idealWidth: 300, idealHeight: 150)
                    }
                } else if let reason = item.reason, !reason.isEmpty {
                    Text(reason).font(.system(size: 10)).foregroundStyle(.orange).lineLimit(1)
                }
            }
            .frame(maxWidth: .infinity, alignment: .topLeading)
        }
        .frame(height: Self.itemHeight(item), alignment: .topLeading)
        .help([item.text, item.condition, item.reason].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "\n"))
        .contextMenu {
            if canEdit && !isClosed {
                Button(strings("编辑事项（已完成项将撤销完成）")) { editor = Editor(itemID: item.stepId, text: item.text, condition: item.condition ?? "") }
                if item.ordinal > 0 { Button(strings("上移")) { send(.init(action: "move", planID: plan.planId, revision: plan.revision, itemID: item.stepId, position: item.ordinal - 1)) } }
                if item.ordinal + 1 < plan.steps.count { Button(strings("下移")) { send(.init(action: "move", planID: plan.planId, revision: plan.revision, itemID: item.stepId, position: item.ordinal + 1)) } }
                if item.assignment != nil {
                    Button(strings("解除子会话关联")) { send(.init(action: "unassign", planID: plan.planId, revision: plan.revision, itemID: item.stepId)) }
                }
                Button(strings("删除事项"), role: .destructive) { pendingRemoval = item }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("\(statusLabel(item.status))，\(item.text)\(item.reason.map { "，\($0)" } ?? "")")
    }
    private func assignmentLabel(_ status: String?) -> String {
        switch status {
        case "running", "processing", "in_progress": strings("执行中")
        case "completed", "complete": strings("本轮已结束")
        case "done": strings("已交付")
        case "failed": strings("执行失败")
        case "blocked": strings("等待条件")
        case "cancelled": strings("已取消")
        case "unknown": strings("状态待确认")
        case "unavailable": strings("不可用")
        case "preparing", "accepted", "waiting_workspace": strings("准备中")
        default: strings("待执行")
        }
    }
    private func symbol(_ status: String) -> String {
        switch status { case "completed": "checkmark.circle.fill"; case "inProgress": "record.circle"; case "blocked": "exclamationmark.circle"; default: "circle" }
    }
    private func statusLabel(_ status: String) -> String {
        switch status { case "completed": strings("已完成"); case "inProgress": strings("进行中"); case "blocked": strings("阻塞"); default: strings("待开始") }
    }
    private func send(_ command: ExecutionChecklistCommand) {
        guard canEdit, !isClosed, !busy else { return }
        busy = true; error = nil
        Task {
            do { try await submit(command) } catch { self.error = error.localizedDescription }
            busy = false
        }
    }
}

private struct ChecklistEditor: View {
    @Environment(\.conversationStrings) private var strings
    @Environment(\.dismiss) private var dismiss
    @State var entryText: String
    @State var entryCondition: String
    var save: (String, String) -> Void
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("清单事项", bundle: .module).font(.headline)
            TextField(strings("要做的事情"), text: $entryText, axis: .vertical).lineLimit(2...4)
            TextField(strings("完成条件（可选）"), text: $entryCondition, axis: .vertical).lineLimit(2...4)
            HStack { Spacer(); Button(strings("取消")) { dismiss() }.buttonStyle(.corptieInline); Button(strings("保存")) { save(entryText, entryCondition) }.buttonStyle(.corptiePrimary)
                .keyboardShortcut(.defaultAction).disabled(entryText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || entryText.count > 2000 || entryCondition.count > 2000) }
        }.padding(20).frame(width: 360)
    }
}

public struct ConversationDetailChecklist<Content: View>: View {
    @Environment(\.conversationStrings) private var strings
    let plan: ConversationExecutionPlan?
    let failed: Bool
    let retry: (() -> Void)?
    let content: (ConversationExecutionPlan) -> Content

    public init(plan: ConversationExecutionPlan?, failed: Bool, retry: (() -> Void)? = nil,
                @ViewBuilder content: @escaping (ConversationExecutionPlan) -> Content) {
        self.plan = plan
        self.failed = failed
        self.retry = retry
        self.content = content
    }

    public var body: some View {
        if plan?.closed != true {
            Group {
                if let plan {
                    content(plan)
                } else {
                    VStack(alignment: .leading, spacing: 8) {
                        Label(strings("执行清单"), systemImage: "list.bullet.clipboard").font(.system(size: 12, weight: .semibold))
                        Text(failed ? strings("清单暂时无法加载") : strings("模型开始执行时将在这里建立清单"))
                            .font(.system(size: 12)).foregroundStyle(.secondary)
                        if failed, let retry { Button(strings("重试"), action: retry).buttonStyle(.corptieActionRow).font(.system(size: 11)) }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .modifier(ConversationDetailModuleSurface())
        }
    }
}
