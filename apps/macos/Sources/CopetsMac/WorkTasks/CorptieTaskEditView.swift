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
    @State private var saveError: String?
    @State private var remoteRoles: [ClientWorkerSessionCreationOptions.Resource] = []

    init(task: CorptieWorkerSession, onSaved: @escaping () -> Void) {
        self.task = task
        self.onSaved = onSaved
        _title = State(initialValue: task.title)
        _mainRoleID = State(initialValue: task.mainRoleId ?? "")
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
                Text(L10n("BOT")).font(.caption).foregroundStyle(.secondary)
                CorptiePicker("BOT", selection: $mainRoleID) {
                    Text(L10n("保留当前设置")).tag(task.mainRoleId ?? "")
                    if ClientWorkspaceScope.isScoped(task.id) {
                        ForEach(remoteRoles, id: \.id) { role in
                            if role.id != task.mainRoleId { Text(role.name).tag(role.id) }
                        }
                    } else {
                        ForEach(client.roles.filter { $0.status == "available" && $0.roleId != task.mainRoleId }) { role in
                            Text(role.name).tag(role.roleId)
                        }
                    }
                }.labelsHidden()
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
        .task(id: task.id) {
            guard ClientWorkspaceScope.isScoped(task.id) else {
                if client.roles.isEmpty { await client.refreshRoles() }
                return
            }
            do {
                let route = try DesktopSessionSync.workspace(task.id)
                let result = try await ClientSessionAPI(transport: route.transport).workerSessionManagement(logicalSessionID: route.owner)
                if !Task.isCancelled { remoteRoles = result.roles }
            } catch { saveError = error.localizedDescription }
        }
    }

    private func save() {
        guard title == task.title || EntityNamePolicy.isValid(title) else { return }
        let changedRole = mainRoleID == task.mainRoleId || mainRoleID.isEmpty ? nil : mainRoleID
        guard title != task.title || changedRole != nil else { dismiss(); return }
        saveError = nil
        Task {
            guard await client.updateWorkerSession(
                workerSessionId: task.id,
                title: title == task.title ? nil : title,
                mainRoleId: changedRole
            ) != nil else {
                saveError = client.errorMessage ?? L10n("会话保存失败。")
                return
            }
            onSaved()
            dismiss()
        }
    }
}
