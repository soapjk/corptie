import AppKit
import CorptieConversation
import SwiftUI
import UniformTypeIdentifiers

/// Both the native editor and its SwiftUI surround use the same import transaction.
/// During drag tracking we inspect types only. File contents are read after drop.
@MainActor
struct ComposerAttachmentInput {
    typealias Snapshot = ComposerImagePasteboard.Snapshot
    let load: @MainActor () async throws -> Snapshot

    static func files(_ urls: [URL]) -> Self {
        Self { Snapshot(items: urls.prefix(ComposerShellMetrics.maximumAttachments + 1).map { [.file($0)] }) }
    }

    static func chooseFiles() -> Self? {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = true
        guard panel.runModal() == .OK, !panel.urls.isEmpty else { return nil }
        return files(panel.urls)
    }

    static let dropTypes = [UTType.fileURL.identifier, UTType.image.identifier]

    static func drop(_ board: NSPasteboard) -> Self? {
        if board.types?.contains(.fileURL) == true || board.types?.contains(ComposerImagePasteboard.legacyFileType) == true {
            let limit = ComposerShellMetrics.maximumAttachments + 1
            let items = (board.pasteboardItems ?? []).prefix(limit).filter { $0.types.contains(.fileURL) }
            if !items.isEmpty {
                let urls = items.compactMap { $0.string(forType: .fileURL).flatMap(URL.init(string:)) }.filter(\.isFileURL)
                let rejected = items.count - urls.count
                return Self { Snapshot(items: urls.map { [.file($0)] }, rejectedItems: rejected) }
            }
            if let paths = board.propertyList(forType: ComposerImagePasteboard.legacyFileType) as? [String] {
                return files(paths.prefix(limit).map { URL(fileURLWithPath: $0) })
            }
        }
        guard let snapshot = ComposerImagePasteboard.capture(board) else { return nil }
        return Self { snapshot }
    }

    static func drop(_ providers: [NSItemProvider]) -> Self? {
        let candidates = providers.lazy.filter { provider in
            dropTypes.contains { provider.hasItemConformingToTypeIdentifier($0) }
        }.prefix(ComposerShellMetrics.maximumAttachments + 1)
        let items = Array(candidates)
        guard !items.isEmpty else { return nil }
        return Self {
            var snapshot = Snapshot(items: [])
            var remaining = ComposerImagePasteboard.maximumTotalBytes
            for provider in items {
                try Task.checkCancellation()
                if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
                    let url: URL? = await withCheckedContinuation { continuation in
                        provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { value, _ in
                            continuation.resume(returning: value as? URL
                                ?? (value as? Data).flatMap { URL(dataRepresentation: $0, relativeTo: nil) }
                                ?? (value as? String).flatMap(URL.init(string:)))
                        }
                    }
                    if let url, url.isFileURL {
                        snapshot.items.append([.file(url)])
                        continue
                    }
                }
                if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
                    let data: Data? = await withCheckedContinuation { continuation in
                        provider.loadDataRepresentation(forTypeIdentifier: UTType.image.identifier) { data, _ in
                            continuation.resume(returning: data)
                        }
                    }
                    if let data, data.count <= remaining {
                        remaining -= data.count
                        snapshot.items.append([.data(data)])
                        continue
                    }
                }
                snapshot.rejectedItems += 1
            }
            return snapshot
        }
    }
}

extension View {
    @MainActor
    func composerAttachmentDrop(_ receive: @escaping @MainActor (ComposerAttachmentInput) -> Void) -> some View {
        onDrop(of: ComposerAttachmentInput.dropTypes, isTargeted: nil) { providers in
            guard let input = ComposerAttachmentInput.drop(providers) else { return false }
            receive(input)
            return true
        }
    }
}

extension ComposerImageImportState {
    func add(_ input: ComposerAttachmentInput, to draft: ComposerDraftBuffer,
             supportsImages: Bool, voiceModel: (@MainActor () async throws -> String?)? = nil,
             store: ComposerDraftImageStore = .shared,
             acceptsDraft: @escaping @MainActor () -> Bool) {
        guard acceptsDraft() else { return }
        let capacity = ComposerShellMetrics.maximumAttachments - draft.attachmentCount
        guard capacity > 0 else { showError(L10n("最多添加 8 个附件。")); return }
        guard !draft.voiceDraft.busy, let token = begin() else {
            showError(L10n("正在添加附件，请稍后再试。"))
            return
        }
        task = Task { @MainActor in
            defer { finish(token) }
            @MainActor func current() -> Bool { !Task.isCancelled && accepts(token) && acceptsDraft() }
            do {
                let snapshot = try await input.load()
                guard current() else { return }
                let batch = Array(snapshot.items.prefix(capacity))
                let hasAudio = batch.contains { item in
                    guard case let .file(url) = item.first else { return false }
                    return ComposerVoiceDraft.isAudio(url)
                }
                let audioModel = hasAudio ? try? await voiceModel?() : nil
                var failures = snapshot.rejectedItems
                var tooLarge = false
                var unsupportedImage = false
                @MainActor func availableBytes() -> Int {
                    ComposerImagePasteboard.maximumBytes - draft.attachmentBytes - draft.voiceDraft.byteCount
                }
                @MainActor func canAppend() -> Bool {
                    current() && draft.attachmentCount < ComposerShellMetrics.maximumAttachments
                }
                for item in batch {
                    guard canAppend() else { return }
                    let url: URL? = if case let .file(url) = item.first { url } else { nil }
                    let scoped = url?.startAccessingSecurityScopedResource() == true
                    defer { if scoped { url?.stopAccessingSecurityScopedResource() } }
                    do {
                        // Keep the native voice experience when the clip is eligible.
                        // Long recordings and unsupported audio formats remain files.
                        if let url, let audioModel, ComposerVoiceDraft.isAudio(url),
                           let entry = try? await ComposerVoiceDraft.Entry.importFile(url, model: audioModel),
                           canAppend(), entry.clip.data.count <= availableBytes(),
                           draft.voiceDraft.appendImported(entry) { continue }
                        guard canAppend() else { return }
                        let isImage = url.map { UTType(filenameExtension: $0.pathExtension)?.conforms(to: .image) == true } ?? true
                        if supportsImages, isImage {
                            let prepared = await ComposerImagePreparation.shared.prepare(.init(items: [item]), capacity: 1)
                            defer { prepared.cleanup() }
                            guard current() else { return }
                            if let source = prepared.images.first {
                                let image = try await store.importImage(at: source.url)
                                guard canAppend(), (image.local?.byteLength ?? 0) <= availableBytes() else {
                                    try? await store.remove(image)
                                    tooLarge = true
                                    continue
                                }
                                draft.images.append(image)
                                continue
                            }
                        }
                        // A file with no native image representation (e.g. SVG)
                        // still travels intact, including on text-only models.
                        guard let url else {
                            if supportsImages { failures += 1 } else { unsupportedImage = true }
                            continue
                        }
                        let file = try await store.importFile(at: url, remainingBytes: availableBytes())
                        guard canAppend(), file.byteLength <= availableBytes() else {
                            try? await store.remove(file)
                            tooLarge = true
                            continue
                        }
                        draft.files.append(file)
                    } catch is CancellationError { return }
                    catch let error as CocoaError where error.code == .fileReadTooLarge { tooLarge = true }
                    catch { failures += 1 }
                }
                guard current() else { return }
                var messages: [String] = []
                if snapshot.items.count > capacity { messages.append(L10n("最多添加 8 个附件。")) }
                if tooLarge { messages.append(L10n("附件总大小不能超过 20 MB。")) }
                if unsupportedImage { messages.append(ComposerImagePasteboard.PasteError.unsupported.message) }
                if failures > 0 { messages.append(L10nFormat("有 %d 个附件未能添加，请检查文件是否为空或无法读取。", failures)) }
                if !messages.isEmpty { showError(messages.joined(separator: "\n"), token: token) }
            } catch is CancellationError { return }
            catch { showError(error.localizedDescription, token: token) }
        }
    }
}
