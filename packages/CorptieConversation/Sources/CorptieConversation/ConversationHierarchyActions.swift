import SwiftUI
import CorptieClientCore

/// One native interaction surface on all three clients. It only prepares
/// existing reviewed Jobs; no Git commands or fabricated test results here.
public struct ConversationHierarchyActions: View {
    private let hierarchy: WorktreeHierarchy
    private let api: @MainActor () async throws -> ClientWorkerSessionHierarchyAPI
    private let prepare: @MainActor (String, String?) async -> Void
    private let localize: (String) -> String
    private let openParent: ((String) -> Void)?
    @State private var activeScope: String?
    private var scopeID: String { "\(hierarchy.rootWorkerSessionId):\(hierarchy.hierarchyRevision):\(hierarchy.bindingRevision)" }
    public init(hierarchy: WorktreeHierarchy, api: @escaping @MainActor () async throws -> ClientWorkerSessionHierarchyAPI,
                prepare: @escaping @MainActor (String,String?) async -> Void,
                openParent: ((String) -> Void)? = nil,
                localize: @escaping (String)->String = { NSLocalizedString($0, comment: "") }) {
        self.hierarchy=hierarchy; self.api=api; self.prepare=prepare; self.openParent=openParent; self.localize=localize
    }
    public var body: some View {
        VStack(alignment:.leading,spacing:8) {
            let target = hierarchy.comparison.branchName ?? "—"
            Text("\(localize(hierarchy.role == "child" ? "父分支" : "维护分支")) · \(target)")
                .font(.caption).foregroundStyle(.secondary)
            if hierarchy.role == "child" {
                if let state=hierarchy.changeState {
                    Text(localize(state == "no_changes" ? "无代码改动" : state == "history_only" ? "仅提交历史变化" : state == "code_changes" ? "存在代码改动" : "工作区状态需要检查"))
                        .font(.caption).foregroundStyle(.secondary)
                }
                operation("合并到父分支","merge_children",hierarchy.actions.mergeToParent)
                operation("同步父分支","sync_children",hierarchy.actions.syncFromParent)
            }
            if hierarchy.childCount > 0 {
                Text("\(hierarchy.integratedChildCount ?? 0)/\(hierarchy.childCount) \(localize("子分支已合入"))").font(.caption)
                operation("合并所有子分支","merge_own_children",hierarchy.actions.mergeChildren)
                operation("所有子分支同步父分支","sync_own_children",hierarchy.actions.syncChildren)
            }
            if hierarchy.role != "child" {
                operation("同步","sync_main",hierarchy.actions.syncFromMain, target: target)
                Divider()
                ConversationIntegrationAcceptance(workerSessionID: hierarchy.rootLogicalSessionId ?? "", api: api, openParent: openParent, localize: localize) { status in
                    Button(localize("合并到") + " " + target) { Task { await prepare("promote_parent",status?.receiptId) } }
                        .buttonStyle(.corptieActionRow)
                        .disabled(!hierarchy.actions.promoteToMain.available)
                }
                .id(scopeID)
            }
        }.disabled(activeScope != scopeID)
        .task(id:scopeID) {
            activeScope=scopeID
        }
        .onDisappear { activeScope=nil }
    }
    private func operation(_ label: String, _ action: String, _ capability: TaskHierarchyAction, target: String? = nil) -> some View {
        Button(localize(label) + (target.map { " " + $0 } ?? "")) { Task { await prepare(action,nil) } }
            .buttonStyle(.corptieActionRow)
            .disabled(!capability.available)
            .help(capability.reason ?? "").accessibilityHint(capability.reason ?? "")
    }
}
