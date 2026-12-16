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
    var body: some View {
        if session.actions?.updatePermissions != nil,
           session.actions?.updatePermissions?.reason != "CAPABILITY_UNSUPPORTED" {
            ComposerPermissionMenu(selection: .init(sandbox: session.external?.sandbox ?? "workspace-write",
                approval: session.external?.approvalPolicy ?? "on-request"),
                disabled: !enabled || saving || session.actions?.updatePermissions?.available != true
                    || session.executionTaskStatus == .running || session.executionTaskStatus == .blocked,
                compact: compact) { choice in
                    guard !saving, enabled else { return }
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
}
