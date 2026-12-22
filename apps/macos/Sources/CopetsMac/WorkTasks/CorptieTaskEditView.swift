import SwiftUI
import CorptieClientCore
import CorptieConversation

struct CorptieTaskEditView: View {
    @ObservedObject private var client = EntityAPIClient.shared
    @Environment(\.dismiss) private var dismiss
    let task: CorptieWorkerSession
    let onSaved: () -> Void

    @State private var title: String
    @State private var mainRoleID: String
    @State private var priority: String
    @State private var saveError: String?

    init(task: CorptieWorkerSession, onSaved: @escaping () -> Void) {
        self.task = task
        self.onSaved = onSaved
        _title = State(initialValue: task.title)
        _mainRoleID = State(initialValue: task.mainRoleId ?? "")
        _priority = State(initialValue: task.priority)
    }

    var body: some View {
        ScrollView {
        VStack(alignment: .leading, spacing: 16) {
            Text(L10n("编辑会话"))
                .font(.title3.bold())

            VStack(alignment: .leading, spacing: 4) {
                Text(L10n("标题"))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                TextField(L10n("会话标题"), text: $title)
                EntityNameValidationMessage(value: title)
            }

            VStack(alignment: .leading, spacing: 4) {
                Text(L10n("Role")).font(.caption).foregroundStyle(.secondary)
                CorptiePicker("Role", selection: $mainRoleID) {
                    Text(L10n("保留当前设置")).tag(task.mainRoleId ?? "")
                    ForEach(AppStateStore.shared.project(task.projectId)?.contributorRoleIds ?? [], id: \.self) { id in
                        if id != task.mainRoleId { Text(AppStateStore.shared.agent(id)?.name ?? id).tag(id) }
                    }
                }.labelsHidden()
            }
            VStack(alignment: .leading, spacing: 4) {
                Text(L10n("优先级"))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                CorptiePicker("", selection: $priority) {
                    Text(L10n("低")).tag("low")
                    Text(L10n("中")).tag("medium")
                    Text(L10n("高")).tag("high")
                    Text(L10n("紧急")).tag("urgent")
                }
                .labelsHidden()
                .frame(maxWidth: 160, alignment: .leading)
            }

            HStack {
                if let saveError {
                    Text(saveError)
                        .font(.caption)
                        .foregroundStyle(.red)
                        .lineLimit(2)
                }
                Spacer()
                Button(L10n("取消")) { dismiss() }.buttonStyle(.corptieInline)
                Button(L10n("保存")) {
                    save()
                }
                .buttonStyle(.corptiePrimary)
                .keyboardShortcut(.defaultAction)
                .disabled(!(title == task.title || EntityNamePolicy.isValid(title)))
            }
        }
        .padding(20)
        }
        .frame(width: 440)
        .frame(maxHeight: 720)
    }

    private func save() {
        guard title == task.title || EntityNamePolicy.isValid(title) else { return }
        saveError = nil
        Task {
            guard await client.updateWorkerSession(
                workerSessionId: task.id,
                title: title == task.title ? nil : title,
                priority: priority,
                mainRoleId: mainRoleID == task.mainRoleId || mainRoleID.isEmpty ? nil : mainRoleID
            ) != nil else {
                saveError = client.errorMessage ?? L10n("会话保存失败。")
                return
            }
            onSaved()
            dismiss()
        }
    }
}
