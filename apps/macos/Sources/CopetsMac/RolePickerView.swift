import SwiftUI
import CorptieConversation

// 任务会话使用当前设备上的可用角色。
struct RolePickerView: View {
    @ObservedObject private var client = EntityAPIClient.shared
    @Binding var selectedIds: Set<String>
    /// 完成回调（可选）：点「完成」时把最终选中集合交回调用方；不传则仅关闭。
    var onDone: ((Set<String>) -> Void)? = nil
    @Environment(\.dismiss) private var dismiss

    @State private var searchText = ""

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .foregroundStyle(.secondary)
                TextField(L10n("搜索 BOT 名称"), text: $searchText)
                    .corptieTextField()
            }
            .padding(12)

            Divider()

            if filteredAgents.isEmpty {
                VStack {
                    Spacer()
                    Text(L10n(searchText.isEmpty ? "No BOTs" : "No Matching BOTs"))
                        .foregroundStyle(.secondary)
                    Spacer()
                }
                .frame(maxWidth: .infinity)
            } else {
                List(filteredAgents) { agent in
                    HStack(spacing: 8) {
                        Image(systemName: selectedIds.contains(agent.roleId) ? "checkmark.circle.fill" : "circle")
                            .foregroundStyle(selectedIds.contains(agent.roleId) ? Color.accentColor : Color.secondary)
                        Label(agent.name, systemImage: "person")
                        Spacer()
                    }
                    .contentShape(Rectangle())
                    .onTapGesture { toggle(agent.roleId) }
                }
                .listStyle(.inset)
            }

            Divider()

            HStack {
                Text(L10nFormat("%lld BOTs Selected", Int64(selectedIds.count)))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Spacer()
                Button(L10n("完成")) {
                    onDone?(selectedIds)
                    dismiss()
                }
                .buttonStyle(.corptiePrimary)
                .keyboardShortcut(.defaultAction)
            }
            .padding(12)
        }
        .frame(width: 420, height: 460)
        .onAppear {
            Task {
                if client.roles.isEmpty { await client.refreshRoles() }
            }
        }
    }

    private var filteredAgents: [Role] {
        let available = client.roles.filter { $0.status == "available" }
        let trimmed = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return available }
        return available.filter { $0.name.localizedCaseInsensitiveContains(trimmed) }
    }

    private func toggle(_ id: String) {
        if selectedIds.contains(id) { selectedIds.remove(id) }
        else { selectedIds.insert(id) }
    }
}
