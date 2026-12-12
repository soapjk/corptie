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

/// A validated receipt can arrive a render pass before the retained page
/// publishes its Session. Bridge that gap without displaying an unconfirmed target.
struct ComposerSuperModeChange {
    private(set) var pending: Bool?
    private(set) var receipt: Bool?
    var failure: String?

    var isWaiting: Bool { pending != nil }

    func isOn(enabled: Bool) -> Bool { receipt ?? enabled }
    func showsEnabledStyle(enabled: Bool) -> Bool { !isWaiting && isOn(enabled: enabled) }

    mutating func begin(_ value: Bool, available: Bool) -> Bool {
        guard available, !isWaiting else { return false }
        pending = value
        failure = nil
        return true
    }

    mutating func finish(failure: String?) {
        guard let pending else { return }
        if failure == nil { receipt = pending }
        self.failure = failure
        self.pending = nil
    }

    mutating func synchronize(with enabled: Bool) {
        if receipt == enabled { receipt = nil }
    }
}

struct ComposerSuperModeControl: View {
    let ownerID: String?
    let enabled: Bool
    let compact: Bool
    let available: Bool
    let isActive: Bool
    var setMode: @MainActor (Bool, String) async -> String? = { value, ownerID in
        let client = EntityAPIClient.shared
        guard await client.setComposerSuperMode(value, logicalSessionID: ownerID) else {
            return client.errorMessage ?? L10n("模式切换失败")
        }
        return nil
    }
    @State private var change = ComposerSuperModeChange()

    var body: some View {
        let waiting = change.isWaiting
        let active = change.showsEnabledStyle(enabled: enabled)
        let hint = waiting ? L10n("Updating…") : (active ? L10n("关闭 Super Agent 模式") : L10n("开启 Super Agent 模式"))
        Toggle(isOn: Binding(get: { change.isOn(enabled: enabled) }, set: requestChange)) {
            HStack(spacing: 4) {
                Text(verbatim: "S")
                    .font(.system(size: 14, weight: .bold, design: .rounded))
                    .foregroundStyle(LinearGradient(
                        colors: waiting ? [.primary, .primary] : [.red, .orange, .yellow, .green, .blue, .purple],
                        startPoint: .topLeading,
                        endPoint: .bottomTrailing
                    ))
                    .saturation(active || waiting ? 1 : 0)
                    .frame(width: 16)
                    .overlay(alignment: .bottom) {
                        if active { Capsule().frame(width: 8, height: 1.5) }
                    }
                if !compact { Text(verbatim: "Super Mode").font(.system(size: 12)) }
            }
            .foregroundStyle(waiting ? Color.primary : (active ? Color.accentColor : Color.secondary))
            .fixedSize().frame(minWidth: 22, minHeight: 22)
            .contentShape(Rectangle())
        }
        .toggleStyle(.button).buttonStyle(.plain)
        .disabled(!available || !isActive || waiting)
        .background {
            // Outside the disabled button style so the band keeps its contrast.
            if waiting && isActive {
                ConsoleActivitySweep().transition(.identity)
            }
        }
        .accessibilityIdentifier("composer.superMode")
        .accessibilityLabel("Super Agent Mode")
        .accessibilityHint(hint)
        .help(hint)
        // Either side can arrive first. Release the override as soon as they agree.
        .onChange(of: change.receipt == enabled) { _, matches in
            if matches { change.synchronize(with: enabled) }
        }
        .conversationCard(isPresented: Binding(get: { isActive && change.failure != nil },
                                               set: { if !$0 { change.failure = nil } })) {
            Text(change.failure ?? "").padding(8)
        }
    }

    private func requestChange(_ value: Bool) {
        guard let ownerID, change.begin(value, available: available && isActive) else { return }
        Task { @MainActor in
            let failure = await setMode(value, ownerID)
            change.finish(failure: failure)
        }
    }
}
