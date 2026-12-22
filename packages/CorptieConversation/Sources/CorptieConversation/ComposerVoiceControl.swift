import CorptieClientCore
import SwiftUI
import UniformTypeIdentifiers
#if os(macOS)
import AppKit
#endif

/// The editor owns these clips until the existing message outbox accepts them.
/// Only the inline meter observes per-sample changes.
@MainActor @Observable
public final class ComposerVoiceDraft {
    public struct Entry: Identifiable, Sendable {
        public let id = UUID()
        public let clip: ClientVoiceClip
        let peaks: [Float]

        public nonisolated static func importFile(_ url: URL, model: String) async throws -> Entry {
            let clip = try await VoiceCapture.shared.importClip(at: url, model: model)
            return await prepare(clip)
        }

        nonisolated static func prepare(_ clip: ClientVoiceClip) async -> Entry {
            await Task.detached(priority: .userInitiated) {
                let peaks = clip.data.withUnsafeBytes { bytes -> [Float] in
                    let samples = UnsafeRawBufferPointer(rebasing: bytes.dropFirst(44)).bindMemory(to: Int16.self)
                    var bars = [Float](repeating: 0, count: 28)
                    for index in bars.indices {
                        let range = (samples.count * index / bars.count)..<(samples.count * (index + 1) / bars.count)
                        var peak: Int = 0
                        for sample in samples[range] { peak = max(peak, abs(Int(sample))) }
                        bars[index] = sqrt(Float(peak) / 32768)
                    }
                    return bars
                }
                return Entry(clip: clip, peaks: peaks)
            }.value
        }
    }

    enum Phase: Equatable {
        case idle, preparing, permission, starting, recording, pausing, paused, resuming, finishing, importing

        var canFinish: Bool { self == .recording || self == .paused }
        var hasRecording: Bool { canFinish || self == .pausing || self == .resuming }
    }
    private(set) var phase: Phase = .idle
    public private(set) var entries: [Entry] = []
    public var busy: Bool { phase != .idle }
    public var hasRecording: Bool { phase.hasRecording }
    public var isEmpty: Bool { entries.isEmpty }
    public var byteCount: Int { entries.reduce(0) { $0 + $1.clip.data.count } }
    private(set) var failure: LocalizedStringKey?
    private(set) var elapsed = 0
    private(set) var levels: [Float] = []
    private var modelID: String?
    private var token: UUID?
    @ObservationIgnored private var work: Task<Void, Never>?
    private let device: any VoiceClipDevice
    let preview = VoiceMessagePlayback()
    private(set) var previewID: UUID?
    public init() { device = VoiceCapture.shared }
    init(device: any VoiceClipDevice) { self.device = device }

    public func canSubmit(text: String, imageCount: Int, imageBytes: Int, currentModel: String?) -> Bool {
        guard !busy else { return false }
        failure = nil
        guard let first = entries.first else { return true }
        if text.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("/") {
            failure = "请单独发送斜杠命令。"
        } else if let currentModel, currentModel != first.clip.model {
            failure = "录音后模型已切换，请切回原模型再发送。"
        } else if imageCount + entries.count > ComposerShellMetrics.maximumAttachments || byteCount + imageBytes > 20 * 1024 * 1024 {
            failure = "最多添加 8 个附件，总大小不能超过 20 MB。"
        } else { return true }
        return false
    }

    public nonisolated static func isAudio(_ url: URL) -> Bool {
        UTType(filenameExtension: url.pathExtension)?.conforms(to: .audio) == true
    }

    public func remove(_ id: UUID) {
        if previewID == id { preview.stop(); previewID = nil }
        failure = nil
        entries.removeAll { $0.id == id }
    }

    public func removeSubmitted(_ submitted: [Entry]) {
        guard !submitted.isEmpty else { return }
        let ids = Set(submitted.map(\.id))
        if let previewID, ids.contains(previewID) { preview.stop(); self.previewID = nil }
        entries.removeAll { ids.contains($0.id) }
    }

    public func restore(_ submitted: [Entry]) {
        if entries.isEmpty && !busy { entries = submitted }
    }

    public func appendImported(_ entry: Entry) -> Bool {
        guard !busy, entries.count < ComposerShellMetrics.maximumAttachments,
              entries.first.map({ $0.clip.model == entry.clip.model }) ?? true else { return false }
        entries.append(entry)
        failure = nil
        return true
    }

    func togglePreview(_ entry: Entry) {
        if previewID == entry.id && preview.task != nil { preview.stop(); previewID = nil; return }
        let previous = preview.task
        preview.stop()
        previewID = entry.id
        preview.toggle(sessionID: entry.id.uuidString) {
            await previous?.value
            return entry.clip.data
        }
    }

    public func cancel() {
        preview.stop()
        previewID = nil
        work?.cancel()
        work = nil
        let previous = token
        reset()
        failure = nil
        if let previous { Task { [device] in await device.cancel(previous) } }
    }

    private func reset() {
        token = nil
        modelID = nil
        phase = .idle
        levels.removeAll(keepingCapacity: true)
        elapsed = 0
        work = nil
    }

    private func target(_ model: @MainActor () async throws -> String?) async throws -> String {
        let selected = try await model()
        try Task.checkCancellation()
        guard let selected, entries.first.map({ $0.clip.model == selected }) ?? true else {
            throw VoiceDraftError.unsupported
        }
        return selected
    }

    private enum VoiceDraftError: Error { case unsupported }

    public func importFiles(_ urls: [URL], imageCount: Int,
                            model: @escaping @MainActor () async throws -> String?) {
        guard !busy, !urls.isEmpty else { return }
        guard urls.count + imageCount + entries.count <= ComposerShellMetrics.maximumAttachments else {
            failure = "最多添加 8 个附件。"
            return
        }
        let id = UUID()
        token = id
        failure = nil
        phase = .importing
        work = Task {
            do {
                let selected = try await target(model)
                var imported: [Entry] = []
                for url in urls {
                    try Task.checkCancellation()
                    imported.append(try await Entry.importFile(url, model: selected))
                }
                guard token == id else { return }
                entries.append(contentsOf: imported)
                reset()
            } catch {
                guard token == id else { return }
                report(error)
            }
        }
    }

    func start(model: @escaping @MainActor () async throws -> String?) {
        guard !busy, entries.count < ComposerShellMetrics.maximumAttachments else { return }
        let id = UUID()
        token = id
        failure = nil
        phase = .preparing
        let priorPlayback = preview.task
        preview.stop()
        previewID = nil
        work = Task {
            do {
                let selected = try await target(model)
                await priorPlayback?.value
                try Task.checkCancellation()
                phase = .permission
                try await device.requestAccess()
                try Task.checkCancellation()
                phase = .starting
                try await device.start(id)
                guard token == id else { await device.cancel(id); return }
                modelID = selected
                try await monitorRecording(id)
            } catch {
                await recordingFailed(id, error: error)
            }
        }
    }

    private func monitorRecording(_ id: UUID) async throws {
        phase = .recording
        while token == id && phase == .recording {
            try await Task.sleep(for: .milliseconds(80))
            let sample = await device.meter(id)
            // A cancelled meter read can return after a quick pause and resume
            // on the same clip. Only the new loop may update or finish it.
            guard !Task.isCancelled, token == id, phase == .recording else { return }
            guard let sample, sample.seconds < Double(ClientVoiceClip.maximumSeconds) else {
                finish(automatic: true)
                return
            }
            let seconds = Int(sample.seconds)
            if seconds != elapsed { elapsed = seconds }
            if levels.count >= 120 { levels.removeFirst() }
            levels.append(sample.level)
        }
    }

    private func recordingFailed(_ id: UUID, error: Error) async {
        guard token == id, !Task.isCancelled else { return }
        await device.cancel(id)
        if token == id { report(error) }
    }

    #if os(macOS)
    func togglePause() {
        guard let id = token, phase.canFinish else { return }
        let resuming = phase == .paused
        phase = resuming ? .resuming : .pausing
        work?.cancel()
        work = Task {
            do {
                if resuming {
                    try await device.resume(id)
                    guard token == id else { return }
                    try await monitorRecording(id)
                } else {
                    let seconds = try await device.pause(id)
                    guard token == id else { return }
                    phase = .paused
                    guard let seconds else { finish(automatic: true); return }
                    elapsed = Int(seconds)
                    work = nil
                }
            } catch {
                await recordingFailed(id, error: error)
            }
        }
    }
    #endif

    func finish(automatic: Bool = false) {
        guard let id = token, let modelID, phase.canFinish else { return }
        phase = .finishing
        work?.cancel()
        work = Task {
            do {
                let clip = try await device.finish(id, model: modelID, automatic: automatic)
                let entry = await Entry.prepare(clip)
                guard token == id else { return }
                entries.append(entry)
                reset()
            } catch {
                await device.cancel(id)
                if token == id { report(error) }
            }
        }
    }

    func interrupt() {
        guard busy else { return }
        cancel()
        report(VoiceCaptureError.interrupted)
    }

    private func report(_ error: Error) {
        let importing = phase == .importing
        reset()
        switch error {
        case VoiceDraftError.unsupported: failure = "当前模型或主机不支持语音，请切换到支持音频输入的模型。"
        case VoiceCaptureError.permission: failure = "请在系统设置中允许 Corptie 使用麦克风。"
        case VoiceCaptureError.busy: failure = "另一窗口正在使用语音功能。"
        case VoiceCaptureError.tooShort: failure = "录音过短，请重新录制。"
        case VoiceCaptureError.tooLong: failure = "请选择不超过 30 秒的音频。"
        case VoiceCaptureError.interrupted: failure = "录音已中断，请重新录制。"
        default: failure = importing ? "无法读取音频文件。" : "无法使用语音，请检查连接和麦克风后重试。"
        }
    }
}

public struct ComposerVoiceControl: View {
    let draft: ComposerVoiceDraft
    let available: Bool
    let model: @MainActor () async throws -> String?
    @Environment(\.scenePhase) private var scenePhase

    public init(draft: ComposerVoiceDraft, available: Bool,
                model: @escaping @MainActor () async throws -> String?) {
        self.draft = draft
        self.available = available
        self.model = model
    }

    public var body: some View {
        let active = draft.phase.hasRecording
        let label = active ? Text("停止录音", bundle: .module) : Text("录制语音", bundle: .module)
        Button {
            if active { draft.finish() }
            else { draft.start(model: model) }
        } label: {
            #if os(macOS)
            if active {
                RecordingActionGlyph(symbol: "stop.fill", tint: .red)
            } else {
                ComposerActionGlyph(systemName: "mic.fill", tint: ComposerPalette.secondaryText,
                                    weight: .semibold, showsSurface: false)
            }
            #else
            ComposerActionGlyph(systemName: active ? "stop.fill" : "mic.fill",
                                tint: active ? .red : ComposerPalette.secondaryText, weight: .semibold, showsSurface: false)
                .background(active ? Color.red.opacity(0.12) : .clear, in: Circle())
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
            #endif
        }
        .buttonStyle(.corptieCircle)
        .disabled(active ? !draft.phase.canFinish : (!available || draft.busy))
        .help(label)
        .accessibilityLabel(label)
        .accessibilityIdentifier(active ? "voice-stop" : "conversation-composer-voice")
        .onChange(of: available) { _, value in if !value && draft.phase != .importing { draft.interrupt() } }
        #if os(macOS)
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didResignActiveNotification)) { _ in
            if draft.phase.hasRecording || draft.phase == .starting { draft.cancel() }
            draft.preview.stop()
        }
        #else
        .onChange(of: scenePhase) { _, phase in
            if phase == .background || (phase == .inactive && (draft.phase == .recording || draft.phase == .starting)) {
                draft.cancel()
            }
            if phase != .active { draft.preview.stop() }
        }
        #endif
        .onDisappear { draft.cancel() }
    }
}

private struct VoiceWaveform: View {
    let levels: [Float]
    var body: some View {
        Canvas { context, size in
            let count = min(120, max(1, Int(size.width / 4)))
            let step = size.width / CGFloat(count)
            var path = Path()
            for column in 0..<count {
                let index = levels.count - count + column
                let amplitude = index < 0 ? 0 : CGFloat(levels[index])
                let height = max(2, size.height * amplitude)
                path.addRoundedRect(in: CGRect(x: CGFloat(column) * step, y: (size.height - height) / 2,
                                               width: 2, height: height), cornerSize: CGSize(width: 1, height: 1))
            }
            context.fill(path, with: .foreground)
        }
        .frame(height: 22)
        .accessibilityHidden(true)
    }
}

public struct ComposerVoiceEditor<Editor: View>: View {
    private let draft: ComposerVoiceDraft
    private let editor: Editor

    public init(draft: ComposerVoiceDraft, @ViewBuilder editor: () -> Editor) {
        self.draft = draft
        self.editor = editor()
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            if draft.busy || draft.failure != nil { VoiceRecordingLine(draft: draft) }
            if !draft.busy { editor }
        }
    }
}

#if os(macOS)
private struct RecordingActionGlyph: View {
    let symbol: String
    let tint: Color
    var busy = false

    var body: some View {
        ComposerActionGlyph(systemName: symbol, tint: tint, isBusy: busy, weight: .semibold, showsSurface: false)
            .background(tint.opacity(0.12), in: Circle())
    }
}
#endif

private struct VoiceRecordingLine: View {
    let draft: ComposerVoiceDraft
    @Environment(\.composerRecordingGrid) private var recordingGrid
    var body: some View {
        HStack(spacing: recordingGrid ? RecordingGrid.gap : 10) {
            if let failure = draft.failure {
                Text(failure, bundle: .module).font(.callout).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("voice-failure")
                Spacer(minLength: 0)
            } else if draft.phase.hasRecording {
                let paused = draft.phase == .paused || draft.phase == .resuming
                HStack(spacing: 10) {
                    Circle().fill(paused ? Color.secondary : Color.red).frame(width: 7, height: 7).accessibilityHidden(true)
                    Text(verbatim: String(format: "0:%02d / 0:%02d", draft.elapsed, ClientVoiceClip.maximumSeconds))
                        .monospacedDigit().font(.callout).fixedSize()
                        .accessibilityLabel(Text(paused ? "录音已暂停" : "录音中", bundle: .module))
                        .accessibilityValue(Text(verbatim: "\(draft.elapsed) / \(ClientVoiceClip.maximumSeconds)"))
                    VoiceWaveform(levels: draft.levels).foregroundStyle(.secondary)
                }
                .padding(.trailing, recordingGrid ? 10 - RecordingGrid.gap : 0)
                #if os(macOS)
                let label = Text(paused ? "继续录音" : "暂停录音", bundle: .module)
                Button(action: draft.togglePause) {
                    RecordingActionGlyph(symbol: paused ? "play.fill" : "pause.fill",
                                         tint: .blue, busy: !draft.phase.canFinish)
                }
                .buttonStyle(.corptieCircle)
                .disabled(!draft.phase.canFinish)
                .help(label)
                .accessibilityLabel(label)
                .accessibilityIdentifier(paused ? "voice-resume" : "voice-pause")
                #endif
            } else {
                ProgressView().controlSize(.small)
                Spacer(minLength: 0)
            }
            Button { draft.cancel() } label: {
                #if os(macOS)
                if draft.hasRecording {
                    RecordingActionGlyph(symbol: "xmark", tint: Color(red: 0.81, green: 0.37, blue: 0.02))
                } else {
                    cancelGlyph
                }
                #else
                cancelGlyph
                #endif
            }
            .buttonStyle(.corptieCircle)
            .accessibilityLabel(Text("取消", bundle: .module))
            .accessibilityIdentifier("voice-cancel")
        }
        .frame(minHeight: ComposerShellMetrics.minimumInputHeight)
    }

    private var cancelGlyph: some View {
        Image(systemName: "xmark").font(.system(size: 12, weight: .semibold))
            .frame(width: 28, height: 28).contentShape(Rectangle())
    }
}

/// Inline siblings of the existing image chips in the same horizontal strip.
public struct ComposerVoiceChips: View {
    let draft: ComposerVoiceDraft
    public init(draft: ComposerVoiceDraft) { self.draft = draft }

    public var body: some View {
        ForEach(draft.entries) { entry in
            let selected = draft.previewID == entry.id
            let playing = selected && draft.preview.task != nil
            let failed = selected && (draft.preview.phase == .failed || draft.preview.phase == .busy)
            HStack(spacing: 0) {
                Button { draft.togglePreview(entry) } label: {
                    HStack(spacing: 7) {
                        Image(systemName: failed ? "arrow.clockwise" : playing ? "stop.fill" : "play.fill")
                            .frame(width: 16)
                        VoiceWaveform(levels: entry.peaks).frame(width: 76).foregroundStyle(.secondary)
                        Text(verbatim: String(format: "0:%02d", entry.clip.seconds)).monospacedDigit()
                    }
                    .font(.caption).padding(.leading, 10).frame(height: 44).contentShape(Rectangle())
                }
                .disabled(draft.busy)
                .accessibilityLabel(failed ? Text("播放失败，点击重试", bundle: .module) :
                    playing ? Text("停止试听", bundle: .module) : Text("试听", bundle: .module))
                .accessibilityValue(Text(verbatim: entry.clip.label))
                .accessibilityIdentifier("composer-voice-preview")
                Button { draft.remove(entry.id) } label: {
                    Image(systemName: "xmark").font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(.secondary).frame(width: 34, height: 44).contentShape(Rectangle())
                }
                .accessibilityLabel(Text("移除语音", bundle: .module))
                .accessibilityIdentifier("composer-voice-remove")
            }
            .buttonStyle(.corptieContainer)
            .frame(height: ComposerShellMetrics.attachmentChipEdge)
            .background(.primary.opacity(0.055), in: RoundedRectangle(cornerRadius: ComposerShellMetrics.attachmentChipCornerRadius))
        }
    }
}
