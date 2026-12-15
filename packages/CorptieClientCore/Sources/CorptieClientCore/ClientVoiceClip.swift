import Foundation

/// The outbox owns immutable, mono 24 kHz PCM16 audio. Only the upload
/// reference travels in the small Session Sync command.
public struct ClientVoiceClip: Codable, Sendable, Equatable {
    public static let sampleRate = 24_000
    public static let maximumSeconds = 30
    public let model: String
    public let data: Data

    public var seconds: Int {
        let bytesPerSecond = Self.sampleRate * 2
        return (data.count - 44 + bytesPerSecond - 1) / bytesPerSecond
    }

    public var label: String { String(format: "🎙 0:%02d", seconds) }

    public init?(pcm16: Data, model: String) {
        guard !model.isEmpty, pcm16.count.isMultiple(of: 2),
              (Self.sampleRate / 2 ... Self.sampleRate * 2 * Self.maximumSeconds).contains(pcm16.count)
        else { return nil }
        var wav = Self.header(pcmBytes: pcm16.count)
        wav.append(pcm16)
        self.model = model
        data = wav
    }

    fileprivate static func header(pcmBytes: Int) -> Data {
        var wav = Data(capacity: 44)
        func append<T: FixedWidthInteger>(_ value: T) {
            withUnsafeBytes(of: value.littleEndian) { wav.append(contentsOf: $0) }
        }
        wav.append(contentsOf: "RIFF".utf8)
        append(UInt32(36 + pcmBytes))
        wav.append(contentsOf: "WAVEfmt ".utf8)
        append(UInt32(16))
        append(UInt16(1)) // linear PCM
        append(UInt16(1)) // mono
        append(UInt32(Self.sampleRate))
        append(UInt32(Self.sampleRate * 2))
        append(UInt16(2))
        append(UInt16(16))
        wav.append(contentsOf: "data".utf8)
        append(UInt32(pcmBytes))
        return wav
    }
}

/// Timelines carry only duration metadata. Playback resolves the original
/// through the authenticated Session and message IDs, even after a model change.
public struct ClientVoiceAttachment: Codable, Sendable, Equatable {
    public let sampleCount: Int

    public init?(sampleCount: Int) {
        let rate = ClientVoiceClip.sampleRate
        guard (rate / 4 ... rate * ClientVoiceClip.maximumSeconds).contains(sampleCount) else { return nil }
        self.sampleCount = sampleCount
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let count = try container.decode(Int.self, forKey: .sampleCount)
        guard let valid = Self(sampleCount: count) else {
            throw DecodingError.dataCorruptedError(forKey: .sampleCount, in: container,
                debugDescription: "Invalid voice sample count")
        }
        self = valid
    }

    public var seconds: Int {
        let rate = ClientVoiceClip.sampleRate
        return (sampleCount + rate - 1) / rate
    }

    func matches(_ data: Data) -> Bool {
        let bytes = sampleCount * 2
        return data.count == 44 + bytes && data.starts(with: ClientVoiceClip.header(pcmBytes: bytes))
    }
}
