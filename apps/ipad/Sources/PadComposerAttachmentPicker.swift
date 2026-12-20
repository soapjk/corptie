import PhotosUI
import SwiftUI
import UniformTypeIdentifiers
import CorptieClientCore
import CorptieConversation

/// Attach the native presenters to the composer, not to the transient menu buttons.
@MainActor
struct PadComposerAttachmentPicker: ViewModifier {
    let importer: PadComposerAttachmentImporter
    @Binding var images: [ClientDraftImage]
    let target: () -> PadComposerAttachmentImporter.Target?
    var policy: () -> PadAttachmentPolicy = { .creation }
    var voice: ComposerVoiceDraft?
    var voiceModel: @MainActor () async throws -> String? = { nil }
    var busy: (Bool) -> Void = { _ in }
    let report: (String) -> Void
    @State private var photos: [PhotosPickerItem] = []

    private var remaining: Int {
        policy().remaining(images: images.count, voices: voice?.entries.count ?? 0)
    }

    private var available: Bool {
        !importer.importing && voice?.busy != true && target() != nil && remaining > 0
    }

    var canAddImages: Bool { available && policy().images }

    var menu: ComposerAttachmentMenuItems {
        let enabled = available
        let allowed = policy()
        let reason: String?
        if remaining == 0 { reason = "附件已满，请先移除一个附件。" }
        else if !enabled { reason = "请等待当前操作完成。" }
        else if !allowed.images { reason = allowed.audio ? "当前会话仅支持音频附件。" : "当前会话不支持附件。" }
        else { reason = nil }
        return ComposerAttachmentMenuItems(
            choosePhotos: { importer.present(.photos, for: target()) }, photosEnabled: enabled && allowed.images,
            chooseFiles: { importer.present(.files, for: target()) }, filesEnabled: enabled && (allowed.images || allowed.audio),
            importing: importer.importing, disabledReason: reason)
    }

    func presented(_ source: PadComposerAttachmentImporter.Source) -> Binding<Bool> {
        Binding(get: { importer.presented == source }, set: { shown in
            if !shown { importer.dismiss(source) }
        })
    }

    func body(content: Content) -> some View {
        content
            .photosPicker(isPresented: presented(.photos), selection: $photos,
                          maxSelectionCount: max(1, remaining), selectionBehavior: .ordered, matching: .images)
            .onChange(of: photos) { _, items in
                guard !items.isEmpty else { return }
                photos = []
                importPhotos(items.map { item in
                    .init {
                        guard let data = try await item.loadTransferable(type: Data.self) else {
                            throw PadImagePreparation.Failure.invalid
                        }
                        try Task.checkCancellation()
                        let ext = item.supportedContentTypes.first?.preferredFilenameExtension ?? "jpg"
                        return try PadImagePreparation.prepare(data, fileName: "照片.\(ext)")
                    }
                })
            }
            .fileImporter(isPresented: presented(.files), allowedContentTypes: policy().fileTypes,
                          allowsMultipleSelection: true, onCompletion: importFiles)
            .onChange(of: target()) {
                importer.cancel()
                photos = []
            }
            .onDisappear {
                // Presenting a full-screen system picker can itself hide the composer.
                if importer.presented == nil { importer.cancel() }
            }
    }

    #if os(iOS)
    func paste() -> Bool {
        guard canAddImages, let item = PadComposerEditor.pastedImage() else { return false }
        load([.data(item.data, name: item.name)])
        return true
    }
    #endif

    func drop(_ data: [Data]) {
        guard canAddImages, !data.isEmpty else { return }
        load(data.map { .data($0, name: "拖入的图片") })
    }

    func importPhotos(_ items: [PadComposerAttachmentImporter.Image]) {
        guard importer.consume(.photos, for: target()), available else { return }
        guard policy().images else {
            report("当前会话不支持发送图片。")
            return
        }
        load(items)
    }

    func importFiles(_ result: Result<[URL], Error>) {
        guard importer.consume(.files, for: target()), available else { return }
        guard case .success(let urls) = result else {
            report("附件读取失败，请重新选择。")
            return
        }
        guard urls.count <= remaining else {
            report("还可添加 \(remaining) 个附件。")
            return
        }
        var audio: [URL] = [], pictures: [URL] = []
        for url in urls {
            if ComposerVoiceDraft.isAudio(url) { audio.append(url) }
            else { pictures.append(url) }
        }
        let allowed = policy()
        guard (audio.isEmpty || allowed.audio), (pictures.isEmpty || allowed.images) else {
            report("当前会话不支持所选附件类型。")
            return
        }
        load(pictures.map(PadComposerAttachmentImporter.Image.file))
        voice?.importFiles(audio, imageCount: images.count + pictures.count, model: voiceModel)
    }

    private func load(_ items: [PadComposerAttachmentImporter.Image]) {
        guard let owner = target() else { return }
        importer.start(items, remaining: remaining, busy: busy) { image in
            let allowed = policy()
            guard target() == owner, allowed.images,
                  allowed.accepts(images, voices: voice?.entries.count ?? 0,
                                  voiceBytes: voice?.byteCount ?? 0, adding: image) else { return false }
            images.append(image)
            return true
        } report: { message in
            if target() == owner { report(message) }
        }
    }
}
