import SwiftUI
import CorptieClientCore
import CorptieConversation

struct SessionComposerPermissionControl: View {
    let session: TaskSession
    let backend: BackendClient
    let enabled: Bool
    var compact: Bool = false
    @State private var saving = false
    @State private var error: String?
    private var unavailableReason: String? {
        guard enabled else { return L10n("当前会话暂时无法更改权限") }
        guard let action = session.actions?.updatePermissions else {
            return session.workspaceSessionID == nil ? L10n("正在读取会话权限") : L10n("主机未提供权限配置，请更新主机")
        }
        guard !action.available else { return nil }
        return ComposerPermissionMenu.restriction(action.reason, detail: session.notReadyReason?.message, localize: L10n)
    }

    var body: some View {
        let busy = session.executionTaskStatus == .running || session.executionTaskStatus == .blocked
        let selection = session.external.flatMap { external -> ComposerPermissionChoice? in
            guard let sandbox = external.sandbox, let policy = external.approvalPolicy else { return nil }
            return .init(sandbox: sandbox, approval: policy)
        }
        ComposerPermissionMenu(selection: selection, disabled: saving, compact: compact, unavailableReason: unavailableReason,
            note: busy ? L10n("下轮生效，当前审批仍需单独确认") : nil) { choice in
                guard !saving, unavailableReason == nil, choice != selection else { return }
                saving = true
                Task { @MainActor in
                    defer { saving = false }
                    do {
                        _ = try await backend.configureComposer(session: session,
                            setting: .permissions(sandbox: choice.sandbox, approvalPolicy: choice.approval))
                    } catch { self.error = error.localizedDescription }
                }
            }
            .alert(L10n("Permission"), isPresented: Binding(get: { error != nil }, set: { if !$0 { error = nil } })) {
                Button(L10n("OK")) { error = nil }
            } message: { Text(error ?? "") }
    }
}
