import CorptieClientCore
import SwiftUI

public extension EnvironmentValues {
    @Entry var composerRecordingGrid = false
}

enum RecordingGrid {
    static let gap: CGFloat = 4
    static let rowHeight = ComposerShellMetrics.minimumInputHeight
    // Both rows center their 28 pt controls within the standard input height.
    static let rowGap = ComposerShellMetrics.actionHitEdge + gap - rowHeight
}

public struct SessionComposerLayout<Editor: View, Toolbar: View>: View {
    @Environment(\.composerRecordingGrid) private var recordingGrid
    let editor: Editor
    let toolbar: Toolbar

    public init(@ViewBuilder editor: () -> Editor, @ViewBuilder toolbar: () -> Toolbar) {
        self.editor = editor()
        self.toolbar = toolbar()
    }

    public var body: some View {
        ConversationComposerChrome(verticalPadding: 10, contentSpacing: recordingGrid ? RecordingGrid.rowGap : 8, headerAtBottom: true) {
            toolbar
                #if os(macOS)
                // Switching models clears usage while the new data loads.
                .frame(minHeight: recordingGrid ? nil : ComposerShellMetrics.usageSlotHeight)
                #endif
        } content: {
            editor
        }
    }
}

/// Widths at which the composer toolbar folds / unfolds its low-value captions.
/// The 80pt band is hysteresis: a drag crossing the boundary once does not
/// oscillate the layout while the pointer hovers near the threshold.
public enum ComposerToolbarDensity {
    public static let collapseBelow: CGFloat = 520
    public static let restoreAbove: CGFloat = 600

    /// Keep the current density for an unmeasured width or inside the band.
    public static func compactPreference(for width: CGFloat) -> Bool? {
        guard width.isFinite, width > 0 else { return nil }
        if width < collapseBelow { return true }
        if width > restoreAbove { return false }
        return nil
    }
}

public struct SessionComposerToolbar<Configuration: View, Usage: View, Voice: View, Action: View>: View {
    @Environment(\.composerRecordingGrid) private var recordingGrid
    private let compact: Bool
    let configuration: Configuration
    let usage: Usage
    let voice: Voice
    let action: Action

    public init(compact: Bool = false, @ViewBuilder configuration: () -> Configuration, @ViewBuilder usage: () -> Usage,
                @ViewBuilder voice: () -> Voice, @ViewBuilder action: () -> Action) {
        self.compact = compact
        self.configuration = configuration()
        self.usage = usage()
        self.voice = voice()
        self.action = action()
    }

    private var spacing: CGFloat {
        // Compact Mac controls already have inset glyphs inside their hit areas.
        #if os(macOS)
        compact ? 0 : 4
        #else
        compact ? 2 : 4
        #endif
    }

    @ViewBuilder private var trailingControls: some View {
        configuration
        voice.fixedSize()
            .padding(.trailing, recordingGrid ? RecordingGrid.gap - spacing : 0)
        action.fixedSize()
    }

    @ViewBuilder private var controls: some View {
        #if os(iOS)
        // Reserve the compact controls even while capabilities and usage
        // arrive. Only a change in available width can add a second row.
        // 32 (mode) + 44 (permission) + 74 (model) + 2 × 44 + four gaps.
        let controlsWidth: CGFloat = 32 + 44 + 74 + 2 * 44 + 4 * spacing
        ComposerEditorRowLayout(minimumEditorWidth: 72, minimumControlsWidth: compact ? controlsWidth : 0, compact: compact) {
            HStack(spacing: spacing) {
                usage.foregroundStyle(ComposerPalette.secondaryText)
                Spacer(minLength: 0)
            }
            HStack(spacing: spacing) { trailingControls }
                .frame(height: 44)
        }
        #else
        HStack(spacing: spacing) {
            usage.foregroundStyle(ComposerPalette.secondaryText)
            Spacer(minLength: 0)
            trailingControls
        }
        #endif
    }

    public var body: some View {
        controls
        .frame(height: recordingGrid ? RecordingGrid.rowHeight : nil)
        .lineLimit(1)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("conversation-composer-toolbar")
    }
}

enum ComposerPrimaryAction: Equatable {
    case send, resume, stop, disabled

    static func resolve(draftIsEmpty: Bool, queuePaused: Bool, canStop: Bool) -> Self {
        if !draftIsEmpty { return .send }
        if queuePaused { return .resume }
        return canStop ? .stop : .disabled
    }
}

/// The decision observes the same draft and queue as the button performing the action.
public struct ComposerActionSurface<Stop: View>: View {
    private let canStop: Bool
    private let stop: Stop
    private let send: ComposerSendControl

    public init(canStop: Bool, @ViewBuilder stop: () -> Stop, send: () -> ComposerSendControl) {
        self.canStop = canStop
        self.stop = stop()
        self.send = send()
    }

    public var body: some View {
        if send.primaryAction(canStop: canStop) == .stop { stop }
        else { send }
    }
}

private struct ComposerPrimaryGlyph: View {
    @Environment(\.colorScheme) private var scheme
    let symbol: String
    let disabled: Bool
    let busy: Bool
    let expandedHitArea: Bool

    var body: some View {
        Group {
            if busy { ProgressView().controlSize(.small) }
            else { Image(systemName: symbol).font(.system(size: symbol == "arrow.up" ? 15 : 12, weight: .bold)) }
        }
        .foregroundStyle(disabled ? Color.secondary : (scheme == .dark ? Color.black : Color.white))
        .frame(width: ComposerShellMetrics.actionHitEdge, height: ComposerShellMetrics.actionHitEdge)
        .background(disabled ? Color.primary.opacity(0.06) : Color.primary, in: Circle())
        #if os(iOS)
        .frame(width: 44, height: 44)
        .contentShape(Rectangle())
        #else
        .contentShape(Circle().inset(by: expandedHitArea ? -2 : 0))
        #endif
    }
}

public struct ComposerSendControl: View {
    let disabled: Bool
    let busy: Bool
    var expandedHitArea = false
    let draftIsEmpty: Bool
    let sendLabel: Text
    let queue: ClientMessageQueueState?
    let queueAPI: (@MainActor () async throws -> ClientSessionAPI)?
    let action: () -> Void

    public init(disabled: Bool, busy: Bool, expandedHitArea: Bool = false, draftIsEmpty: Bool = false,
                sendLabel: Text? = nil, queue: ClientMessageQueueState? = nil,
                queueAPI: (@MainActor () async throws -> ClientSessionAPI)? = nil,
                action: @escaping () -> Void) {
        self.disabled = disabled
        self.busy = busy
        self.expandedHitArea = expandedHitArea
        self.draftIsEmpty = draftIsEmpty
        self.sendLabel = sendLabel ?? Text("发送", bundle: .module)
        self.queue = queue
        self.queueAPI = queueAPI
        self.action = action
    }

    fileprivate func primaryAction(canStop: Bool) -> ComposerPrimaryAction {
        .resolve(draftIsEmpty: draftIsEmpty, queuePaused: queue?.pausedGeneration != nil, canStop: canStop)
    }

    public var body: some View {
        let generation = queue?.pausedGeneration
        let mode = primaryAction(canStop: false)
        let resumeOnly = mode == .resume
        let busy = self.busy || (resumeOnly && queue?.isResuming == true)
        let disabled = self.disabled || busy || mode == .disabled || (resumeOnly && queueAPI == nil)
        let label = generation == nil ? sendLabel
            : resumeOnly ? Text("继续队列", bundle: .module) : Text("发送并继续队列", bundle: .module)
        Button {
            if draftIsEmpty {
                guard let queue, let generation, let queueAPI else { return }
                // A failed request is shown in the queue shortcut, even if its card is closed.
                Task { try? await queue.resume(generation: generation, api: queueAPI) }
            } else { action() }
        } label: {
            ComposerPrimaryGlyph(symbol: resumeOnly ? "play.fill" : "arrow.up",
                                 disabled: disabled, busy: busy, expandedHitArea: expandedHitArea)
        }
        .buttonStyle(.corptieShaped).disabled(disabled)
        .help(label)
        .accessibilityLabel(label)
        .accessibilityIdentifier("conversation-composer-send")
    }
}

public struct ComposerStopControl: View {
    let disabled: Bool
    let stopping: Bool
    let action: () -> Void

    public init(disabled: Bool, stopping: Bool, action: @escaping () -> Void) {
        self.disabled = disabled
        self.stopping = stopping
        self.action = action
    }

    public var body: some View {
        Button(action: action) {
            ComposerPrimaryGlyph(symbol: "stop.fill", disabled: disabled || stopping,
                                 busy: stopping, expandedHitArea: true)
        }
        .buttonStyle(.corptieShaped)
        .disabled(disabled || stopping)
        .help(Text("停止当前运行并暂停消息队列", bundle: .module))
        .accessibilityLabel(Text("停止当前运行并暂停消息队列", bundle: .module))
        .accessibilityIdentifier("conversation-stop")
    }
}
