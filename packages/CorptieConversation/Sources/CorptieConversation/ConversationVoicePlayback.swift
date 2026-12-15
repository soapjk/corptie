import CorptieClientCore
import SwiftUI

/// The currently playing card alone owns the request and device token.
/// Recycled rows and late downloads cannot stop a newer clip or a recording.
@MainActor @Observable
final class VoiceMessagePlayback {
    enum Phase { case ready, loading, playing, busy, failed }
    private(set) var phase: Phase = .ready
    private static weak var current: VoiceMessagePlayback?
    private var sessionID: String?
    private var token: UUID?
    private(set) var task: Task<Void, Never>?

    static func stop(in sessionID: String) {
        if current?.sessionID == sessionID { current?.stop() }
    }

    func toggle(sessionID: String, load: @escaping @MainActor () async throws -> Data) {
        if token != nil { stop(); return }
        let previous = Self.current?.token
        Self.current?.stop()
        let id = UUID()
        token = id
        self.sessionID = sessionID
        Self.current = self
        phase = .loading
        task = Task {
            var result = Phase.ready
            do {
                if let previous { await VoiceCapture.shared.cancel(previous) }
                try Task.checkCancellation()
                let data = try await load()
                try Task.checkCancellation()
                let duration = try await VoiceCapture.shared.play(data: data, id: id)
                try Task.checkCancellation()
                phase = .playing
                try await Task.sleep(for: .seconds(duration))
            } catch is CancellationError {
                result = .ready
            } catch VoiceCaptureError.busy {
                result = .busy
            } catch {
                result = .failed
            }
            await VoiceCapture.shared.cancel(id)
            guard token == id else { return }
            phase = result
            release()
        }
    }

    func stop() {
        task?.cancel()
        phase = .ready
        release()
    }

    private func release() {
        if Self.current === self { Self.current = nil }
        token = nil
        task = nil
        sessionID = nil
    }
}

public struct ConversationVoiceAttachments: View {
    let sessionID: String
    let clips: [ClientVoiceAttachment]
    let load: @MainActor (Int, ClientVoiceAttachment) async throws -> Data

    public init(sessionID: String, clips: [ClientVoiceAttachment],
                load: @escaping @MainActor (Int, ClientVoiceAttachment) async throws -> Data) {
        self.sessionID = sessionID
        self.clips = clips
        self.load = load
    }

    public var body: some View {
        VStack(spacing: 0) {
            ForEach(clips.indices, id: \.self) { index in
                ConversationVoicePlayback(sessionID: sessionID, attachment: clips[index]) {
                    try await load(index, clips[index])
                }
                .accessibilityIdentifier("conversation-message-voice-\(index)")
            }
        }
    }
}

public struct ConversationVoicePlayback: View {
    public static let height: CGFloat = 40
    public static let minimumWidth: CGFloat = 146
    private let sessionID: String
    private let attachment: ClientVoiceAttachment
    private let load: @MainActor () async throws -> Data
    @Environment(\.scenePhase) private var scenePhase
    @State private var playback = VoiceMessagePlayback()

    public init(sessionID: String, attachment: ClientVoiceAttachment,
                load: @escaping @MainActor () async throws -> Data) {
        self.sessionID = sessionID
        self.attachment = attachment
        self.load = load
    }

    public static func stop(in sessionID: String) {
        VoiceMessagePlayback.stop(in: sessionID)
    }

    private var label: Text {
        switch playback.phase {
        case .ready: Text("播放语音", bundle: .module)
        case .loading: Text("取消加载语音", bundle: .module)
        case .playing: Text("停止播放", bundle: .module)
        case .busy: Text("语音设备忙，点击重试", bundle: .module)
        case .failed: Text("播放失败，点击重试", bundle: .module)
        }
    }

    public var body: some View {
        let duration = String(format: "0:%02d", attachment.seconds)
        Button {
            playback.toggle(sessionID: sessionID, load: load)
        } label: {
            HStack(spacing: 9) {
                Group {
                    switch playback.phase {
                    case .loading: ProgressView().controlSize(.small)
                    case .playing: Image(systemName: "stop.fill")
                    case .ready: Image(systemName: "play.fill")
                    case .busy, .failed: Image(systemName: "arrow.clockwise")
                    }
                }.frame(width: 18)
                if playback.phase == .failed || playback.phase == .busy {
                    label.font(.caption).lineLimit(1).minimumScaleFactor(0.75)
                } else {
                    Image(systemName: "waveform").font(.title3)
                    Text(verbatim: duration).monospacedDigit().font(.callout)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .frame(height: Self.height)
            .contentShape(Rectangle())
        }
        .buttonStyle(.corptieInline)
        .accessibilityIdentifier("conversation-message-voice")
        .accessibilityLabel(label)
        .accessibilityValue(Text(verbatim: duration))
        .onDisappear { playback.stop() }
        .onChange(of: scenePhase) { _, phase in if phase != .active { playback.stop() } }
    }
}
