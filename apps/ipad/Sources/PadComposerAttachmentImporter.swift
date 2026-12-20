import Foundation
import Observation
import UniformTypeIdentifiers
import CorptieClientCore
import CorptieConversation

/// Creation has a local image draft. Only a bound session advertises upload and audio capabilities.
struct PadAttachmentPolicy {
    let images: Bool
    let audio: Bool
    let countLimit: Int
    let byteLimit: Int

    static let creation = PadAttachmentPolicy(images: true, audio: false)

    init(images: Bool, audio: Bool, uploads: ClientSessionCapabilities.ImageUploads? = nil) {
        self.images = images
        self.audio = audio
        let count = ComposerShellMetrics.maximumAttachments
        let bytes = PadImagePreparation.maximumBytes
        countLimit = max(0, min(count, uploads?.maximumImages ?? count))
        byteLimit = max(0, min(bytes, uploads?.maximumBytes ?? bytes))
    }

    init(session: ClientSessionCapabilities?) {
        self.init(images: session?.sendImages == true, audio: session?.sendAudio == true, uploads: session?.imageUploads)
    }

    var fileTypes: [UTType] {
        (images ? [UTType.image] : []) + (audio ? [UTType.audio] : [])
    }

    func remaining(images: Int, voices: Int) -> Int { max(0, countLimit - images - voices) }

    func accepts(_ images: [ClientDraftImage], voices: Int, voiceBytes: Int, adding image: ClientDraftImage? = nil) -> Bool {
        images.count + voices + (image == nil ? 0 : 1) <= countLimit
            && images.reduce(voiceBytes + (image?.data.count ?? 0)) { $0 + $1.data.count } <= byteLimit
    }

    var limitMessage: String {
        let size = ByteCountFormatter.string(fromByteCount: Int64(byteLimit), countStyle: .binary)
        return "最多添加 \(countLimit) 个附件，总大小不能超过 \(size)。"
    }
}

@MainActor @Observable
final class PadComposerAttachmentImporter {
    enum Source { case photos, files }
    enum Target: Equatable {
        case creation(scope: String, project: String?, revision: Int)
        case session(scope: String, id: String, logicalID: String?, binding: String?)
    }

    private(set) var presented: Source?
    @ObservationIgnored private var pending: (source: Source, target: Target)?
    private(set) var importing = false
    @ObservationIgnored private(set) var work: Task<Void, Never>?
    @ObservationIgnored private var onFinish: (() -> Void)?

    func present(_ source: Source, for target: Target?) {
        guard let target, !importing, presented == nil else { return }
        pending = (source, target)
        presented = source
    }

    // SwiftUI may dismiss the sheet before it delivers the selection.
    func dismiss(_ source: Source) {
        if presented == source { presented = nil }
    }

    func consume(_ source: Source, for target: Target?) -> Bool {
        guard let request = pending, request.source == source else { return false }
        pending = nil
        dismiss(source)
        return request.target == target
    }

    struct Image: Sendable {
        let load: @Sendable () async throws -> ClientDraftImage

        static func data(_ data: Data, name: String) -> Self {
            Self { try PadImagePreparation.prepare(data, fileName: name) }
        }

        static func file(_ url: URL) -> Self {
            Self {
                let accessed = url.startAccessingSecurityScopedResource()
                defer { if accessed { url.stopAccessingSecurityScopedResource() } }
                guard let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize,
                      size > 0, size <= PadImagePreparation.maximumBytes else {
                    throw PadImagePreparation.Failure.tooLarge
                }
                return try PadImagePreparation.prepare(Data(contentsOf: url), fileName: url.lastPathComponent)
            }
        }
    }

    /// Load one asset at a time off the main actor. An obsolete task may finish a decode,
    /// but it must never commit its result or release the next draft's busy state.
    func start(_ items: [Image], remaining: Int, busy: @escaping (Bool) -> Void,
               append: @escaping (ClientDraftImage) -> Bool, report: @escaping (String) -> Void) {
        guard !importing, !items.isEmpty else { return }
        guard items.count <= remaining else {
            report("还可添加 \(remaining) 个附件。")
            return
        }
        importing = true
        busy(true)
        onFinish = { busy(false) }
        work = Task {
            var failed = 0
            var overLimit = false
            for item in items {
                guard !Task.isCancelled else { return }
                do {
                    let image = try await item.load()
                    guard !Task.isCancelled else { return }
                    if !append(image) { failed += 1; overLimit = true }
                } catch {
                    guard !Task.isCancelled else { return }
                    failed += 1
                }
            }
            if failed > 0 {
                let reason = overLimit ? "请检查附件数量和总大小。" : "请检查图片格式、大小或下载状态。"
                report("有 \(failed) 张图片未添加，\(reason)")
            }
            finish()
        }
    }

    func cancel() {
        pending = nil
        presented = nil
        work?.cancel()
        finish()
    }

    private func finish() {
        work = nil
        importing = false
        onFinish?()
        onFinish = nil
    }
}
