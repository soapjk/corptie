import CorptieClientCore
import SwiftUI

public struct SessionComposerLayout<Editor: View, Toolbar: View>: View {
    let editor: Editor
    let toolbar: Toolbar

    public init(@ViewBuilder editor: () -> Editor, @ViewBuilder toolbar: () -> Toolbar) {
        self.editor = editor()
        self.toolbar = toolbar()
    }

    public var body: some View {
        ConversationComposerChrome(verticalPadding: 10, contentSpacing: 8, headerAtBottom: true) {
            toolbar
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

public struct SessionComposerToolbar<More: View, Status: View, Controls: View>: View {
    let more: More
    let status: Status
    let controls: Controls

    public init(@ViewBuilder more: () -> More, @ViewBuilder status: () -> Status,
                @ViewBuilder controls: () -> Controls) {
        self.more = more()
        self.status = status()
        self.controls = controls()
    }

    public var body: some View {
        HStack(spacing: 8) {
            more
            status.frame(maxWidth: .infinity, alignment: .leading)
            controls
        }
        .lineLimit(1)
        .accessibilityIdentifier("conversation-composer-toolbar")
    }
}

public struct ComposerActionSurface<Model: View, Stop: View, Send: View>: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let showsModel: Bool
    let showsStop: Bool
    private let model: Model
    private let stop: Stop
    private let send: Send

    public init(showsModel: Bool, showsStop: Bool, @ViewBuilder model: () -> Model,
         @ViewBuilder stop: () -> Stop, @ViewBuilder send: () -> Send) {
        self.showsModel = showsModel; self.showsStop = showsStop
        self.model = model(); self.stop = stop(); self.send = send()
    }

    public var body: some View {
        HStack(spacing: 6) {
            if showsModel { model }
            if showsStop { stop.transition(.move(edge: .trailing).combined(with: .opacity)) }
            send
        }
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.18), value: showsStop)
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

    public var body: some View {
        let generation = queue?.pausedGeneration
        let resumeOnly = draftIsEmpty && generation != nil
        let busy = self.busy || (resumeOnly && queue?.isResuming == true)
        let disabled = self.disabled || busy || (draftIsEmpty && (!resumeOnly || queueAPI == nil))
        let label = generation == nil ? sendLabel
            : resumeOnly ? Text("继续队列", bundle: .module) : Text("发送并继续队列", bundle: .module)
        Button {
            if draftIsEmpty {
                guard let queue, let generation, let queueAPI else { return }
                // A failed request is shown in the queue shortcut, even if its card is closed.
                Task { try? await queue.resume(generation: generation, api: queueAPI) }
            } else { action() }
        } label: {
            Group {
                if busy { ProgressView().controlSize(.small) }
                else { Image(systemName: resumeOnly ? "play.fill" : "arrow.up").font(.system(size: 13, weight: .semibold)) }
            }
            .foregroundStyle(disabled ? Color.secondary : Color.white)
            .frame(width: ComposerShellMetrics.actionHitEdge, height: ComposerShellMetrics.actionHitEdge)
            .background(disabled ? Color.primary.opacity(0.06) : Color.accentColor, in: Circle())
            .contentShape(Circle().inset(by: expandedHitArea ? -8 : 0))
        }
        .buttonStyle(.corptieInline).disabled(disabled)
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
        let tint: Color = stopping ? .gray : .red
        Button(action: action) {
            Image(systemName: "stop.fill")
                .font(.system(size: 10, weight: .bold))
                .foregroundStyle(tint)
                .frame(width: ComposerShellMetrics.actionHitEdge, height: ComposerShellMetrics.actionHitEdge)
                .background(tint.opacity(0.12), in: Circle())
                .contentShape(Circle())
        }
        .buttonStyle(.corptieInline)
        .disabled(disabled)
        .accessibilityLabel(Text("停止当前运行并暂停消息队列", bundle: .module))
        .accessibilityIdentifier("conversation-stop")
    }
}
