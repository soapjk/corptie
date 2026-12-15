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
            let view = ComposerVoiceControl(available: enabled, model: {
                Issue.record("No model lookup until tapped")
                return nil
            }, submit: { _ in Issue.record("Unexpected submission"); return false })
                .environment(\.colorScheme, scheme)
            let renderer = ImageRenderer(content: view)
            let image = try #require(renderer.cgImage)
            #expect(image.width > 0 && image.width <= 44)
            #expect(image.height > 0 && image.height <= 44)
        }
    }
    #endif
}
