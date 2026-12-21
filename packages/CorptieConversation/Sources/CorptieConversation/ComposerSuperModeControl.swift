import SwiftUI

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

public struct ComposerSuperModeControl: View {
    let ownerID: String?
    let enabled: Bool
    let compact: Bool
    let available: Bool
    let isActive: Bool
    private let localize: @MainActor (String) -> String
    private let setMode: @MainActor (Bool, String) async -> String?
    @State private var change = ComposerSuperModeChange()

    public init(ownerID: String?, enabled: Bool, compact: Bool, available: Bool, isActive: Bool,
                localize: @escaping @MainActor (String) -> String = { NSLocalizedString($0, comment: "") },
                setMode: @escaping @MainActor (Bool, String) async -> String?) {
        self.ownerID = ownerID
        self.enabled = enabled
        self.compact = compact
        self.available = available
        self.isActive = isActive
        self.localize = localize
        self.setMode = setMode
    }

    public var body: some View {
        let waiting = change.isWaiting
        let active = change.showsEnabledStyle(enabled: enabled)
        let hint = waiting ? localize("Updating…") : (active ? localize("关闭 Super Agent 模式") : localize("开启 Super Agent 模式"))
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
                if !compact { Text("Super Mode", bundle: .module).font(.system(size: 12)) }
            }
            .foregroundStyle(waiting ? Color.primary : (active ? Color.accentColor : Color.secondary))
            .fixedSize()
            #if os(macOS)
            .frame(minWidth: 22, minHeight: 22)
            #else
            .frame(minWidth: 32, minHeight: 32)
            #endif
            .contentShape(Rectangle())
        }
        .toggleStyle(.button).buttonStyle(.corptieInline)
        .disabled(!available || !isActive || waiting)
        #if os(macOS)
        .background {
            // Outside the disabled button style so the band keeps its contrast.
            if waiting && isActive {
                ConsoleActivitySweep().transition(.identity)
            }
        }
        #else
        .opacity(waiting && isActive ? 0 : 1)
        .overlay {
            if waiting && isActive { ProgressView().controlSize(.small).allowsHitTesting(false) }
        }
        #endif
        .accessibilityIdentifier("composer.superMode")
        .accessibilityLabel(Text("Super Agent Mode", bundle: .module))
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
