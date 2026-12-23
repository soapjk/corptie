import CorptieClientCore
import CorptieConversation

/// Derive the button state and the submitted options from the same inspected scope.
struct TaskDeletionReview {
    let controls: TaskDeletionOptionVisibility
    let requiresSessionStop: Bool
    let processes: [ClientDeletionProcess]
    let blockers: [CorptieWorkerSessionDeletionRisk]
    let options: ClientWorkerSessionDeletionOptions

    init(plan: CorptieWorkerSessionDeletionPlan, deleteWorktree: Bool, selection: ClientWorkerSessionDeletionOptions) {
        let active = deleteWorktree ? plan.blockers : plan.blockers.filter {
            TaskDeletionConfirmationPolicy.isTaskLevelBlocker($0.code)
        }
        let controls = TaskDeletionOptionVisibility(blockerCodes: active.lazy.map(\.code),
                                                    childCount: plan.childWorkerSessionIds?.count ?? 0)
        self.controls = controls
        requiresSessionStop = active.contains { $0.code == "SESSION_BUSY" }
        processes = active.flatMap { $0.processes ?? [] }

        // The process action explicitly confirms stopping background work. A running
        // conversation still needs the separate user choice, even when both are present.
        var options = selection
        if !requiresSessionStop { options.stopRunning = controls.stopBackground }
        if !controls.deleteAssociatedWorkerSessions { options.deleteAssociatedWorkerSessions = false }
        self.options = options
        blockers = active.filter { !options.resolves($0.code) }
    }

    /// Resolvable blockers already have a visible consent control.
    var blockingMessages: [String] {
        blockers.compactMap { blocker in
            switch blocker.code {
            case "SESSION_BUSY", "TASK_BACKGROUND_WORK_RUNNING", "SHARED_WITH_ACTIVE_TASK",
                 "START_IN_PROGRESS", "ACTIVE_WORKTREE_INTEGRATION_JOB":
                nil
            default:
                blocker.message
            }
        }
    }
}

extension CorptieWorkerSessionDeletionPlan {
    /// A child is compared with its parent, which may itself be ahead of main.
    @MainActor var codeWarning: String? {
        var files = 0
        var hasChanges = worktree?.dirty == true
        var mergeWarning: String?
        var other: [String] = []
        for risk in risks {
            switch risk.code {
            case "UNCOMMITTED_CHANGES", "UNTRACKED_FILES":
                hasChanges = true
                files += risk.files?.count ?? 0
            case "NOT_DELIVERED_TO_PARENT":
                if let count = risk.commitCount, count > 0 {
                    mergeWarning = L10nFormat("%d 个提交未交付到父分支", count)
                } else {
                    mergeWarning = L10n("有提交未交付到父分支")
                }
            case "NOT_MERGED_INTO_MAIN":
                mergeWarning = Self.mergeWarning(risk.commitCount ?? worktree?.aheadOfMain ?? 0)
            default:
                other.append(risk.message)
            }
        }
        if mergeWarning == nil, parentWorkerSessionId == nil, let worktree, !worktree.mergedIntoMain {
            mergeWarning = Self.mergeWarning(worktree.aheadOfMain)
        }
        var warnings: [String] = []
        if hasChanges {
            warnings.append(files > 0 ? L10nFormat("%d 个文件未提交", files) : L10n("有未提交的改动"))
        }
        if let mergeWarning { warnings.append(mergeWarning) }
        warnings.append(contentsOf: other)
        return warnings.isEmpty ? nil : warnings.joined(separator: L10n("，"))
    }

    @MainActor private static func mergeWarning(_ count: Int) -> String {
        count > 0 ? L10nFormat("%d 个提交未合并", count) : L10n("有尚未合并的提交")
    }

    @MainActor var linkedDeletionSummary: String? {
        let children = childWorkerSessionIds?.count ?? 0
        var items: [String] = []
        if children > 0 { items.append(L10nFormat("%d 个子任务", children)) }
        if associatedSessionCount > 0 {
            items.append(L10nFormat("%d 个会话及全部历史", associatedSessionCount))
        }
        return items.isEmpty ? nil : items.joined(separator: L10n("、"))
    }
}
