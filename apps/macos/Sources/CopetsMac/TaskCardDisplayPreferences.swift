import SwiftUI

/// Local presentation preference, independent of Session pinning and Task lifecycle.
@MainActor
final class TaskCardDisplayPreferences: ObservableObject {
    static let shared = TaskCardDisplayPreferences(defaults: CorptieAppEnvironment.userDefaults)
    static let key = "console.taskCards.fixedDisplay.v1"
    @Published private(set) var workerSessionIDs: Set<String>
    private let defaults: UserDefaults

    init(defaults: UserDefaults) {
        self.defaults = defaults
        workerSessionIDs = Set(defaults.stringArray(forKey: Self.key) ?? [])
    }

    func setFixed(_ fixed: Bool, workerSessionID: String) {
        guard workerSessionIDs.contains(workerSessionID) != fixed else { return }
        var next = workerSessionIDs
        if fixed { next.insert(workerSessionID) } else { next.remove(workerSessionID) }
        defaults.set(next.sorted(), forKey: Self.key)
        workerSessionIDs = next
    }
}

struct TaskFixedDisplayMenuItem: View {
    @ObservedObject private var preferences = TaskCardDisplayPreferences.shared
    let task: CorptieWorkerSession

    var body: some View {
        let fixed = preferences.workerSessionIDs.contains(task.id)
        Button(fixed ? L10n("取消固定展示") : L10n("固定展示"), systemImage: fixed ? "bookmark.slash" : "bookmark") {
            preferences.setFixed(!fixed, workerSessionID: task.id)
        }
        .disabled(task.deletionStatus != nil || (task.archived == true && !fixed))
        .help(L10n("在本机实验卡片面板中持续展示，不受是否需要介入影响。"))
    }
}
