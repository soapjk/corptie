import AVFoundation
import CorptieClientCore
import Foundation

enum VoiceCaptureError: Error {
    case permission, busy, interrupted, tooShort, unavailable
}

/// The device and audio session are process-wide. A late dismissal in one
/// window must never stop another window's microphone or playback.
actor VoiceCapture {
    static let shared = VoiceCapture()
    private var owner: UUID?
    private var recorder: AVAudioRecorder?
    private var player: AVAudioPlayer?
    private var temporaryFile: URL?
    #if os(iOS)
    private var previousSession: (AVAudioSession.Category, AVAudioSession.Mode, AVAudioSession.CategoryOptions)?
    #endif

    func start(_ id: UUID) throws {
        guard owner == nil else { throw VoiceCaptureError.busy }
        try Task.checkCancellation()
        owner = id
        do {
            #if os(iOS)
            try activate(.record)
            #endif
            let url = FileManager.default.temporaryDirectory.appendingPathComponent("voice-\(id.uuidString).caf")
            temporaryFile = url
            let device = try AVAudioRecorder(url: url, settings: [
                AVFormatIDKey: kAudioFormatLinearPCM,
                AVSampleRateKey: Double(ClientVoiceClip.sampleRate),
                AVNumberOfChannelsKey: 1,
                AVLinearPCMBitDepthKey: 16,
                AVLinearPCMIsFloatKey: false,
                AVLinearPCMIsBigEndianKey: false
            ])
            recorder = device
            guard device.prepareToRecord() else { throw VoiceCaptureError.unavailable }
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
            try Task.checkCancellation()
            guard device.record(forDuration: Double(ClientVoiceClip.maximumSeconds)) else {
                throw VoiceCaptureError.unavailable
            }
        } catch {
            cancel(id)
            throw error
        }
    }

    func isRecording(_ id: UUID) -> Bool { owner == id && recorder?.isRecording == true }

    func finish(_ id: UUID, model: String, automatic: Bool) throws -> ClientVoiceClip {
        guard owner == id, let recorder, let url = temporaryFile else { throw VoiceCaptureError.interrupted }
        defer { cancel(id) }
        recorder.stop()
        return try Self.decodeRecording(at: url, model: model, automatic: automatic)
    }

    static func decodeRecording(at url: URL, model: String, automatic: Bool) throws -> ClientVoiceClip {
        let file = try AVAudioFile(forReading: url, commonFormat: .pcmFormatInt16, interleaved: false)
        let rate = ClientVoiceClip.sampleRate
        let frames = min(Int(file.length), rate * ClientVoiceClip.maximumSeconds)
        guard !automatic || frames >= rate * (ClientVoiceClip.maximumSeconds - 1) else {
            throw VoiceCaptureError.interrupted
        }
        guard frames >= rate / 4 else { throw VoiceCaptureError.tooShort }
        guard file.processingFormat.channelCount == 1, file.processingFormat.sampleRate == Double(rate),
              let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: 16_384)
        else { throw VoiceCaptureError.unavailable }
        // AVAudioFile can return fewer frames than requested even before EOF.
        // Keep the read buffer bounded and never send a truncated recording.
        var pcm = Data(capacity: frames * 2)
        var remaining = frames
        while remaining > 0 {
            let count = min(remaining, Int(buffer.frameCapacity))
            try file.read(into: buffer, frameCount: AVAudioFrameCount(count))
            let read = Int(buffer.frameLength)
            guard read > 0, read <= count, let samples = buffer.int16ChannelData?[0]
            else { throw VoiceCaptureError.interrupted }
            pcm.append(UnsafeRawBufferPointer(start: samples, count: read * 2).bindMemory(to: UInt8.self))
            remaining -= read
        }
        guard let clip = ClientVoiceClip(pcm16: pcm, model: model) else { throw VoiceCaptureError.unavailable }
        return clip
    }

    func play(_ clip: ClientVoiceClip, id: UUID) throws -> TimeInterval {
        try play(data: clip.data, id: id)
    }

    func play(data: Data, id: UUID) throws -> TimeInterval {
        guard owner == nil else { throw VoiceCaptureError.busy }
        try Task.checkCancellation()
        owner = id
        do {
            #if os(iOS)
            try activate(.playback)
            #endif
            let preview = try AVAudioPlayer(data: data)
            player = preview
            guard preview.play() else { throw VoiceCaptureError.unavailable }
            return preview.duration
        } catch {
            cancel(id)
            throw error
        }
    }

    func cancel(_ id: UUID) {
        guard owner == id else { return }
        recorder?.stop()
        recorder = nil
        player?.stop()
        player = nil
        if let temporaryFile { try? FileManager.default.removeItem(at: temporaryFile) }
        temporaryFile = nil
        #if os(iOS)
        if let previousSession {
            let session = AVAudioSession.sharedInstance()
            try? session.setActive(false, options: .notifyOthersOnDeactivation)
            try? session.setCategory(previousSession.0, mode: previousSession.1, options: previousSession.2)
            self.previousSession = nil
        }
        #endif
        owner = nil
    }

    #if os(iOS)
    private func activate(_ category: AVAudioSession.Category) throws {
        let session = AVAudioSession.sharedInstance()
        previousSession = (session.category, session.mode, session.categoryOptions)
        try session.setCategory(category, mode: .default)
        try session.setActive(true)
    }
    #endif
}
