import AVFoundation
import CorptieClientCore
import SwiftUI

/// Recording is a separate message. Opening, sending or cancelling it never
/// reads the text editor or takes ownership of its current attachments.
public struct ComposerVoiceControl: View {
    private let available: Bool
    private let model: @MainActor () async throws -> String?
    private let submit: @MainActor (ClientVoiceClip) async -> Bool
    @State private var presented = false
    @Environment(\.scenePhase) private var scenePhase

    public init(available: Bool, model: @escaping @MainActor () async throws -> String?,
                submit: @escaping @MainActor (ClientVoiceClip) async -> Bool) {
        self.available = available
        self.model = model
        self.submit = submit
    }

    public var body: some View {
        Button { presented = true } label: {
            ComposerActionGlyph(systemName: "mic.fill", tint: ComposerPalette.secondaryText,
                                weight: .semibold, showsSurface: false)
                #if os(iOS)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
                #endif
        }
        .buttonStyle(.corptieCircle)
        .disabled(!available)
        .help(Text("录制语音", bundle: .module))
        .accessibilityLabel(Text("录制语音", bundle: .module))
        .accessibilityIdentifier("conversation-composer-voice")
        .popover(isPresented: $presented, arrowEdge: .bottom) {
            VoiceClipPanel(available: available, model: model, submit: submit, close: { presented = false })
                .presentationCompactAdaptation(.popover)
        }
        .onChange(of: scenePhase) { _, phase in if phase == .background { presented = false } }
        .onDisappear { presented = false }
    }
}

private struct VoiceClipPanel: View {
    let available: Bool
    let model: @MainActor () async throws -> String?
    let submit: @MainActor (ClientVoiceClip) async -> Bool
    let close: () -> Void

    @State private var id = UUID()
    @State private var recordingModel: String?
    @State private var elapsed = 0
    @State private var clip: ClientVoiceClip?
    @State private var notice: LocalizedStringKey?
    @State private var playing = false
    @State private var submitting = false
    @State private var failure: LocalizedStringKey?
    @State private var previewTask: Task<Void, Never>?
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        VStack(spacing: 12) {
            if let failure {
                Text(failure, bundle: .module).font(.callout)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("voice-failure")
            } else if let clip {
                HStack {
                    Button(action: { togglePlayback(clip) }) {
                        Image(systemName: playing ? "stop.fill" : "play.fill")
                            .frame(width: 32, height: 32)
                    }
                    .buttonStyle(.corptieCircle)
                    .accessibilityLabel(playing ? Text("停止试听", bundle: .module) : Text("试听", bundle: .module))
                    .disabled(submitting)
                    Text(verbatim: clip.label).monospacedDigit()
                    Spacer()
                    ComposerSendControl(disabled: !available || submitting, busy: submitting, sendLabel: Text("发送语音", bundle: .module)) {
                        send(clip)
                    }
                }
                Text(verbatim: clip.model).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                if let notice { Text(notice, bundle: .module).font(.caption) }
            } else if let recordingModel {
                HStack {
                    Image(systemName: "mic.fill").foregroundStyle(.red).accessibilityHidden(true)
                    Text("录音中", bundle: .module)
                    Text(verbatim: String(format: "0:%02d / 0:%02d", elapsed, ClientVoiceClip.maximumSeconds))
                        .monospacedDigit().font(.callout)
                }
                Button { finish(recordingModel, automatic: false) } label: {
                    Text("停止录音", bundle: .module).frame(minHeight: 28)
                }
                .buttonStyle(.corptiePrimary)
                .accessibilityIdentifier("voice-stop")
            } else {
                ProgressView().controlSize(.small)
            }
            Button { cancel(); close() } label: {
                Text("取消", bundle: .module).frame(minHeight: 28)
            }
            .buttonStyle(.corptieInline)
            .disabled(submitting)
            .accessibilityIdentifier("voice-cancel")
        }
        .lineLimit(nil)
        .padding(16)
        .frame(width: 250)
        .interactiveDismissDisabled(submitting)
        .task { await record() }
        .onChange(of: available) { _, enabled in
            if !enabled && clip == nil && !submitting { cancel(); close() }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active && (recordingModel != nil || playing) { cancel(); close() }
        }
        .onDisappear { cancel() }
    }

    private func record() async {
        let token = id
        do {
            guard let target = try await model() else {
                failure = "当前模型或主机不支持语音，请切换到支持音频输入的模型。"
                return
            }
            guard token == id, !Task.isCancelled else { return }
            guard scenePhase == .active else { close(); return }
            guard Bundle.main.object(forInfoDictionaryKey: "NSMicrophoneUsageDescription") != nil else {
                throw VoiceCaptureError.unavailable
            }
            guard await AVCaptureDevice.requestAccess(for: .audio) else { throw VoiceCaptureError.permission }
            guard token == id, !Task.isCancelled, scenePhase != .background else { return }
            try await VoiceCapture.shared.start(token)
            guard token == id, !Task.isCancelled else {
                await VoiceCapture.shared.cancel(token)
                return
            }
            recordingModel = target
            let started = ContinuousClock.now
            while token == id && recordingModel != nil {
                try await Task.sleep(for: .seconds(1))
                let active = await VoiceCapture.shared.isRecording(token)
                guard token == id, recordingModel != nil else { return }
                elapsed = min(ClientVoiceClip.maximumSeconds, Int(started.duration(to: .now).components.seconds))
                if !active || elapsed >= ClientVoiceClip.maximumSeconds {
                    finish(target, automatic: true)
                    return
                }
            }
        } catch {
            await VoiceCapture.shared.cancel(token)
            if token == id, !Task.isCancelled { report(error) }
        }
    }

    private func finish(_ target: String, automatic: Bool) {
        let token = id
        recordingModel = nil
        Task {
            do {
                let result = try await VoiceCapture.shared.finish(token, model: target, automatic: automatic)
                if token == id { clip = result }
            } catch { if token == id { report(error) } }
        }
    }

    private func togglePlayback(_ clip: ClientVoiceClip) {
        let token = id
        if playing {
            previewTask?.cancel()
            return
        }
        playing = true
        previewTask = Task {
            do {
                let duration = try await VoiceCapture.shared.play(clip, id: token)
                try await Task.sleep(for: .seconds(duration))
            } catch {
                if !Task.isCancelled, token == id { notice = "无法试听，仍可发送这段录音。" }
            }
            await VoiceCapture.shared.cancel(token)
            if token == id { playing = false }
        }
    }

    private func send(_ clip: ClientVoiceClip) {
        guard !submitting else { return }
        submitting = true
        let token = id
        previewTask?.cancel()
        Task {
            await VoiceCapture.shared.cancel(token)
            guard token == id else { return }
            if await submit(clip) { close() }
            else { submitting = false; notice = "语音未能发送，请重试。" }
        }
    }

    private func cancel() {
        let token = id
        id = UUID()
        previewTask?.cancel()
        recordingModel = nil
        clip = nil
        Task { await VoiceCapture.shared.cancel(token) }
    }

    private func report(_ error: Error) {
        switch error {
        case VoiceCaptureError.permission: failure = "请在系统设置中允许 Corptie 使用麦克风。"
        case VoiceCaptureError.busy: failure = "另一窗口正在使用语音功能。"
        case VoiceCaptureError.tooShort: failure = "录音过短，请重新录制。"
        case VoiceCaptureError.interrupted: failure = "录音已中断，请重新录制。"
        default: failure = "无法使用语音，请检查连接和麦克风后重试。"
        }
    }
}
