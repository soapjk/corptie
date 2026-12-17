import AVFoundation
import CorptieClientCore
import SwiftUI
import Testing
@testable import CorptieConversation

struct VoiceCaptureTests {
    @Test(arguments: [6_000, 24_001, 719_999, 720_000])
    func convertsMonoCAFWithoutChangingSamples(_ frames: Int) throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".caf")
        defer { try? FileManager.default.removeItem(at: url) }
        let format = try #require(AVAudioFormat(commonFormat: .pcmFormatInt16,
            sampleRate: 24_000, channels: 1, interleaved: false))
        let buffer = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frames)))
        buffer.frameLength = AVAudioFrameCount(frames)
        let samples = try #require(buffer.int16ChannelData?[0])
        for index in 0..<frames { samples[index] = Int16(truncatingIfNeeded: index) }
        do {
            let file = try AVAudioFile(forWriting: url, settings: format.settings,
                                       commonFormat: .pcmFormatInt16, interleaved: false)
            try file.write(from: buffer)
        }
        let clip = try VoiceCapture.decodeRecording(at: url, model: "voice", automatic: frames >= 719_999)
        #expect(clip.data.prefix(4) == Data("RIFF".utf8))
        #expect(clip.data.dropFirst(44) == Data(bytes: samples, count: frames * 2))
        #expect(clip.seconds == (frames + 23_999) / 24_000)
        if frames < 24_000 {
            #expect(throws: VoiceCaptureError.self) {
                try VoiceCapture.decodeRecording(at: url, model: "voice", automatic: true)
            }
        }
    }

    @Test func importsStereoFilesAsMonoAndRejectsOverlongAudio() async throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".caf")
        defer { try? FileManager.default.removeItem(at: url) }
        let format = try #require(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2))
        let buffer = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 48_000))
        buffer.frameLength = buffer.frameCapacity
        let channels = try #require(buffer.floatChannelData)
        for i in 0..<48_000 {
            channels[0][i] = Float(i % 100) / 200
            channels[1][i] = 0
        }
        func write(seconds: Int) throws {
            let file = try AVAudioFile(forWriting: url, settings: format.settings)
            for _ in 0..<seconds { try file.write(from: buffer) }
        }
        try write(seconds: 1)
        let clip = try await VoiceCapture.shared.importClip(at: url, model: "fixture")
        #expect(clip.data.count == 44 + 48_000)
        let entry = await ComposerVoiceDraft.Entry.prepare(clip)
        #expect(entry.peaks.count == 28)
        #expect(entry.peaks.contains { $0 > 0.1 })
        try write(seconds: 31)
        await #expect(throws: VoiceCaptureError.tooLong) {
            try await VoiceCapture.shared.importClip(at: url, model: "fixture")
        }
    }

    @Test @MainActor func removesOnlySubmittedAudioAndKeepsNewDraftOnLateFailure() async throws {
        let draft = ComposerVoiceDraft()
        let clip = try #require(ClientVoiceClip(pcm16: Data(count: 24_000), model: "fixture"))
        let first = await ComposerVoiceDraft.Entry.prepare(clip)
        let next = await ComposerVoiceDraft.Entry.prepare(clip)
        draft.restore([first, next])
        #expect(!draft.canSubmit(text: "hello", imageCount: 7, imageBytes: 0, currentModel: "fixture"))
        #expect(!draft.canSubmit(text: "hello", imageCount: 1, imageBytes: 20 * 1024 * 1024, currentModel: "fixture"))
        #expect(!draft.canSubmit(text: "/clear", imageCount: 0, imageBytes: 0, currentModel: "fixture"))
        #expect(!draft.canSubmit(text: "hello", imageCount: 1, imageBytes: 20, currentModel: "other"))
        #expect(draft.canSubmit(text: "hello", imageCount: 1, imageBytes: 20, currentModel: "fixture"))
        draft.removeSubmitted([first])
        draft.restore([first])
        #expect(draft.entries.map(\.id) == [next.id])
    }

    @Test func rejectsOversizedShortAndPartialSamples() {
        for count in [0, 11_998, 12_001, 1_440_002] {
            #expect(ClientVoiceClip(pcm16: Data(count: count), model: "voice") == nil)
        }
    }

    @MainActor @Test func switchingMessagesOrLeavingTheSessionCancelsInFlightPlayback() async {
        let first = VoiceMessagePlayback()
        let second = VoiceMessagePlayback()
        let (started, continuation) = AsyncStream<Void>.makeStream()
        first.toggle(sessionID: "first") {
            continuation.yield(())
            continuation.finish()
            try await Task.sleep(for: .seconds(30))
            Issue.record("Replaced recording was not cancelled")
            return Data()
        }
        #expect(first.phase == .loading)
        for await _ in started { break }
        let firstRequest = first.task
        second.toggle(sessionID: "second") { throw ClientConnectionError.invalidResponse }
        #expect(first.phase == .ready)
        VoiceMessagePlayback.stop(in: "first")
        #expect(second.phase == .loading)
        await firstRequest?.value
        await second.task?.value
        #expect(second.phase == .failed)
        second.toggle(sessionID: "second") { throw VoiceCaptureError.busy }
        await second.task?.value
        #expect(second.phase == .busy)
        second.toggle(sessionID: "second") {
            Issue.record("Cancelled card started a download")
            return Data()
        }
        let cancelled = second.task
        VoiceMessagePlayback.stop(in: "second")
        await cancelled?.value
        #expect(second.phase == .ready)
    }

    #if os(macOS)
    @Test func recordingCuesResolveToThreeDistinctPlayableSystemSounds() throws {
        var sources = Set<URL>()
        for cue in VoiceRecordingCue.allCases {
            let player = try #require(cue.makePlayer())
            let url = try #require(player.url)
            #expect(url.path.hasPrefix("/System/Library/"))
            #expect(player.duration > 0 && player.duration < 2)
            #expect(!player.isPlaying)
            sources.insert(url)
        }
        #expect(sources.count == 3)
    }

    @Test @MainActor func timelineVoiceDoesNotLoadMediaOnMount() throws {
        let attachment = try #require(ClientVoiceAttachment(sampleCount: 720_000))
        let button = ConversationVoicePlayback(sessionID: "history", attachment: attachment) {
            Issue.record("Audio must only be fetched on tap")
            return Data()
        }
        let image = try #require(ImageRenderer(content: button.frame(width: ConversationVoicePlayback.minimumWidth)).cgImage)
        #expect(image.height == Int(ConversationVoicePlayback.height))
    }

    @Test(arguments: [ColorScheme.light, .dark])
    @MainActor func idleButtonRendersInOneActionSlotWithoutOpeningTheDevice(_ scheme: ColorScheme) throws {
        for enabled in [true, false] {
            let view = ComposerVoiceControl(draft: ComposerVoiceDraft(), available: enabled, model: {
                Issue.record("No model lookup until tapped")
                return nil
            })
                .environment(\.colorScheme, scheme)
            let renderer = ImageRenderer(content: view)
            let image = try #require(renderer.cgImage)
            #expect(image.width > 0 && image.width <= 44)
            #expect(image.height > 0 && image.height <= 44)
        }
    }
    #endif
}
