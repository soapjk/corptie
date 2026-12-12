import SwiftUI
import CorptieConversation

struct ComposerPermissionChoice: Equatable {
    let sandbox: String
    let approval: String
    static let choices = [
        Self(sandbox: "read-only", approval: "on-request"),
        Self(sandbox: "workspace-write", approval: "on-request"),
        Self(sandbox: "danger-full-access", approval: "never")
    ]
    @MainActor var title: String {
        switch sandbox {
        case "read-only": L10n("Read Only")
        case "workspace-write": L10n("Workspace Write")
        case "danger-full-access": L10n("Full Access")
        default: L10n("Permission")
        }
    }
}

struct ComposerPermissionMenu: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let selection: ComposerPermissionChoice
    let disabled: Bool
    var compact: Bool = false
    let select: (ComposerPermissionChoice) -> Void
    var body: some View {
        Menu {
            ForEach(ComposerPermissionChoice.choices, id: \.sandbox) { choice in
                Button { select(choice) } label: {
                    HStack {
                        Text(choice.title)
                        if choice == selection { Image(systemName: "checkmark") }
                    }
                }
            }
        } label: {
            HStack(spacing: 4) {
                Image(systemName: "shield")
                if !compact {
                    Text(selection.title)
                        .lineLimit(1)
                        .transition(.opacity)
                }
            }
            .font(.system(size: 12))
            .animation(reduceMotion ? nil : .easeInOut(duration: 0.18), value: compact)
        }
        .menuStyle(.borderlessButton).menuIndicator(.hidden)
        .fixedSize().disabled(disabled)
        .help(selection.title)
        .accessibilityLabel(L10n("Permission"))
        .accessibilityValue(selection.title)
    }
}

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
                disabled: !enabled || saving || session.actions?.updatePermissions?.available != true,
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

enum ComposerServiceTier {
    static func fastID(_ tiers: [CodexServiceTier]?) -> String? {
        tiers?.first(where: { $0.id == "fast" })?.id
            ?? tiers?.first(where: { $0.id == "priority" })?.id
    }
    static func isFast(_ tier: String?) -> Bool { tier == "fast" || tier == "priority" }
}

struct ComposerSuperModeControl: View {
    let ownerID: String?
    let enabled: Bool
    let compact: Bool
    let available: Bool
    @State private var pending: Bool?
    @State private var failure: String?

    var body: some View {
        let active = pending ?? enabled
        Toggle(isOn: Binding(get: { active }, set: change)) {
            HStack(spacing: 4) {
                Text(verbatim: "S")
                    .font(.system(size: 14, weight: .bold, design: .rounded))
                    .foregroundStyle(LinearGradient(
                        colors: [.red, .orange, .yellow, .green, .blue, .purple],
                        startPoint: .topLeading,
                        endPoint: .bottomTrailing
                    ))
                    .saturation(active ? 1 : 0)
                    .frame(width: 16)
                    .overlay(alignment: .bottom) {
                        if active { Capsule().frame(width: 8, height: 1.5) }
                    }
                if !compact { Text(verbatim: "Super Mode").font(.system(size: 12)) }
            }
            .foregroundStyle(active ? Color.accentColor : Color.secondary)
            .fixedSize().frame(minWidth: 22, minHeight: 22)
            .contentShape(Rectangle())
        }
        .toggleStyle(.button).buttonStyle(.plain)
        .disabled(!available || pending != nil)
        .accessibilityIdentifier("composer.superMode")
        .accessibilityLabel("Super Agent Mode")
        .help(active ? L10n("关闭 Super Agent 模式") : L10n("开启 Super Agent 模式"))
        .conversationCard(isPresented: Binding(get: { failure != nil }, set: { if !$0 { failure = nil } })) {
            Text(failure ?? "").padding(8)
        }
    }

    private func change(_ value: Bool) {
        guard available, pending == nil, let ownerID else { return }
        pending = value
        Task { @MainActor in
            let client = EntityAPIClient.shared
            if !(await client.setComposerSuperMode(value, logicalSessionID: ownerID)) {
                failure = client.errorMessage ?? L10n("模式切换失败")
            }
            pending = nil
        }
    }
}
