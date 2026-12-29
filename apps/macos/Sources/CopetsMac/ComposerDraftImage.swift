import Foundation
import CryptoKit
import ImageIO
import UniformTypeIdentifiers
import CorptieClientCore

/// A draft owns a local immutable copy. A withdrawn, already delivered image
/// may retain its server reference; it is never deleted by editing a draft.
struct ComposerDraftImage: Codable, Hashable, Identifiable, Sendable {
    struct Local: Codable, Hashable, Sendable {
        let id: UUID
        let fileURL: URL
        let thumbnailURL: URL
        let byteLength: Int
    }
    let local: Local?
    let server: ChatImageReference?
    var id: String { local?.id.uuidString ?? server?.id ?? "invalid" }
    var previewURL: URL? { local?.thumbnailURL }

    enum CodingKeys: String, CodingKey { case local, server }
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        let local = try values.decodeIfPresent(Local.self, forKey: .local)
        let server = try values.decodeIfPresent(ChatImageReference.self, forKey: .server)
        guard (local == nil) != (server == nil) else {
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath,
                debugDescription: "A draft image must have exactly one owner"))
        }
        self.local = local; self.server = server
    }

    init(local: Local) { self.local = local; server = nil }
    init(server: ChatImageReference) { self.server = server; local = nil }
    init(managedPath: String, originalPath: String?) {
        self.init(server: ChatImageReference(managedPath: managedPath, originalPath: originalPath))
    }
}

/// The original name is display metadata, never a storage path.
struct ComposerDraftFile: Codable, Hashable, Identifiable, Sendable {
    let id: UUID
    let fileName: String
    let byteLength: Int
}

struct PersistedComposerDraft: Codable, Sendable {
    var text: String
    var images: [ComposerDraftImage]
    var mentions: [ConversationMention]? = nil
    var restoredWithdrawalIDs: Set<String>? = nil
    var files: [ComposerDraftFile]? = nil

    var hasUnsentContent: Bool {
        !text.isEmpty || !images.isEmpty || files?.isEmpty == false || mentions?.isEmpty == false
    }
}

/// No transport or backend dependency. All file work runs on this actor;
/// original clipboard/source files can disappear immediately after import.
actor ComposerDraftImageStore {
    @MainActor static let shared = ComposerDraftImageStore(directory:
        CorptieAppEnvironment.clientDirectory
            .appendingPathComponent("ComposerDrafts", isDirectory: true))
    let directory: URL
    private var pendingRemovals: [String: [URL]] = [:]
    init(directory: URL) { self.directory = directory }

    private func fileURL(_ file: ComposerDraftFile) -> URL {
        directory.appendingPathComponent(file.id.uuidString + ".attachment")
    }

    private func readFile(_ url: URL, limit: Int) throws -> Data {
        guard url.isFileURL else { throw CocoaError(.fileReadUnsupportedScheme) }
        let values = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
        guard values.isRegularFile == true, values.isSymbolicLink != true,
              let size = values.fileSize, size > 0 else { throw CocoaError(.fileReadUnknown) }
        guard size <= limit else { throw CocoaError(.fileReadTooLarge) }
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        guard let bytes = try handle.read(upToCount: size + 1), bytes.count == size else {
            throw CocoaError(.fileReadCorruptFile)
        }
        return bytes
    }

    func importFile(at source: URL, remainingBytes: Int) throws -> ComposerDraftFile {
        let bytes = try readFile(source, limit: min(remainingBytes, ComposerImagePasteboard.maximumBytes))
        try Task.checkCancellation()
        try prepareDirectory()
        let name = source.lastPathComponent.components(separatedBy: .controlCharacters.union(.newlines)
            .union(CharacterSet(charactersIn: "\\"))).joined(separator: "_")
        let file = ComposerDraftFile(id: UUID(), fileName: name, byteLength: bytes.count)
        let url = fileURL(file)
        do {
            try bytes.write(to: url, options: .atomic)
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
            return file
        } catch {
            try? FileManager.default.removeItem(at: url)
            throw error
        }
    }

    func outgoingFiles(_ files: [ComposerDraftFile]) throws -> [ClientDraftFile] {
        var available = ComposerImagePasteboard.maximumBytes
        return try files.map { file in
            let data = try readFile(fileURL(file), limit: available)
            guard data.count == file.byteLength else { throw CocoaError(.fileReadCorruptFile) }
            available -= data.count
            return ClientDraftFile(fileName: file.fileName, data: data)
        }
    }

    func importImage(at source: URL) throws -> ComposerDraftImage {
        try prepareDirectory()
        let bytes = try Data(contentsOf: source)
        guard !bytes.isEmpty, bytes.count <= ComposerImagePasteboard.maximumBytes,
              let imageSource = CGImageSourceCreateWithData(bytes as CFData, nil),
              let thumbnail = CGImageSourceCreateThumbnailAtIndex(imageSource, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: 160
              ] as CFDictionary) else { throw ComposerImagePasteboard.PasteError.unreadable }
        let id = UUID()
        let ext = source.pathExtension.isEmpty ? "png" : source.pathExtension
        let file = directory.appendingPathComponent(id.uuidString + "." + ext)
        let preview = directory.appendingPathComponent(id.uuidString + ".thumbnail.png")
        do {
            try bytes.write(to: file, options: .atomic)
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
            guard let destination = CGImageDestinationCreateWithURL(preview as CFURL, UTType.png.identifier as CFString, 1, nil) else {
                throw CocoaError(.fileWriteUnknown)
            }
            CGImageDestinationAddImage(destination, thumbnail, nil)
            guard CGImageDestinationFinalize(destination) else { throw CocoaError(.fileWriteUnknown) }
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: preview.path)
        } catch {
            try? FileManager.default.removeItem(at: file)
            try? FileManager.default.removeItem(at: preview)
            throw error
        }
        return ComposerDraftImage(local: .init(id: id, fileURL: file, thumbnailURL: preview,
            byteLength: bytes.count))
    }

    func previewData(at url: URL) throws -> Data {
        try assertOwned(url)
        let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
        guard size > 0, size <= ComposerImagePasteboard.maximumBytes else { throw CocoaError(.fileReadTooLarge) }
        return try Data(contentsOf: url)
    }

    func creationMessage(_ input: UnifiedCreationSubmission) throws -> ClientCreationMessage {
        let files = try outgoingFiles(input.files)
        var available = ComposerImagePasteboard.maximumBytes - files.reduce(0) { $0 + $1.data.count }
        let images = try input.images.map { image -> ClientCreationMessage.Attachment in
            if let pin = try image.server?.validatedPin() { return .reference(pin) }
            guard let local = image.local else { throw CocoaError(.fileReadNoSuchFile) }
            try assertOwned(local.fileURL)
            let data = try readFile(local.fileURL, limit: available)
            guard data.count == local.byteLength else { throw CocoaError(.fileReadCorruptFile) }
            available -= data.count
            return .bytes(local.fileURL.lastPathComponent, data)
        }
        return ClientCreationMessage(text: input.text, images: images, files: files,
            reasoningLevel: input.reasoningLevel,
            serviceTier: input.supportsServiceTier ? input.serviceTier : nil)
    }

    func outgoingImages(_ images: [ComposerDraftImage]) throws -> [ClientDraftImage] {
        try images.compactMap { image in
            guard let local = image.local else { return nil }
            try assertOwned(local.fileURL)
            let data = try Data(contentsOf: local.fileURL)
            guard data.count <= ComposerImagePasteboard.maximumBytes else { throw CocoaError(.fileReadTooLarge) }
            return ClientDraftImage(fileName: local.fileURL.lastPathComponent, data: data)
        }
    }

    func remove(_ image: ComposerDraftImage) throws {
        guard let local = image.local else { return }
        try scheduleRemoval(image.id, urls: [local.fileURL, local.thumbnailURL])
    }

    func remove(_ file: ComposerDraftFile) throws {
        try scheduleRemoval(file.id.uuidString, urls: [fileURL(file)])
    }

    private func scheduleRemoval(_ id: String, urls: [URL]) throws {
        // A delayed manifest save or another draft can still own this file.
        // Deletion is deferred until all durable draft references are gone.
        if try referencedAttachmentIDs().contains(id) { pendingRemovals[id] = urls; return }
        try removeFiles(id, urls: urls)
    }

    private func removeFiles(_ id: String, urls: [URL]) throws {
        pendingRemovals.removeValue(forKey: id)
        for url in urls {
            try assertOwned(url)
            if FileManager.default.fileExists(atPath: url.path) { try FileManager.default.removeItem(at: url) }
        }
    }

    func save(_ draft: PersistedComposerDraft, sessionID: String) throws {
        try prepareDirectory()
        let url = manifest(sessionID)
        try JSONEncoder().encode(draft).write(to: url, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
        if !pendingRemovals.isEmpty, let referenced = try? referencedAttachmentIDs() {
            for (id, urls) in pendingRemovals where !referenced.contains(id) {
                try? removeFiles(id, urls: urls)
            }
        }
    }
    private func referencedAttachmentIDs() throws -> Set<String> {
        guard FileManager.default.fileExists(atPath: directory.path) else { return [] }
        var ids = Set<String>()
        for file in try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
            where file.pathExtension == "draft" {
            let draft = try JSONDecoder().decode(PersistedComposerDraft.self, from: Data(contentsOf: file))
            ids.formUnion(draft.images.map(\.id))
            ids.formUnion((draft.files ?? []).map { $0.id.uuidString })
        }
        return ids
    }
    func load(sessionID: String) throws -> PersistedComposerDraft? {
        let url = manifest(sessionID)
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        var draft = try JSONDecoder().decode(PersistedComposerDraft.self, from: Data(contentsOf: url))
        // Older manifests used absolute URLs. Only reopen the matching UUID
        // inside this store, including after a data-root move.
        draft.images = try draft.images.map { image in
            guard let local = image.local else { return image }
            let id = local.id.uuidString
            guard local.fileURL.deletingPathExtension().lastPathComponent == id,
                  local.thumbnailURL.lastPathComponent == id + ".thumbnail.png" else {
                throw CocoaError(.fileReadNoPermission)
            }
            let file = directory.appendingPathComponent(local.fileURL.lastPathComponent)
            let preview = directory.appendingPathComponent(local.thumbnailURL.lastPathComponent)
            try assertOwned(file)
            try assertOwned(preview)
            return ComposerDraftImage(local: .init(id: local.id, fileURL: file, thumbnailURL: preview,
                                                    byteLength: local.byteLength))
        }
        return draft
    }
    func removeDraft(sessionID: String, currentImages: [ComposerDraftImage] = [], currentFiles: [ComposerDraftFile] = [],
                     preserveUnsent: Bool = false) throws {
        let persisted = try load(sessionID: sessionID)
        if preserveUnsent && (persisted?.hasUnsentContent == true || !currentImages.isEmpty || !currentFiles.isEmpty) { return }
        if persisted != nil { try FileManager.default.removeItem(at: manifest(sessionID)) }
        for image in Set(currentImages + (persisted?.images ?? [])) { try remove(image) }
        for file in Set(currentFiles + (persisted?.files ?? [])) { try remove(file) }
    }

    private func manifest(_ id: String) -> URL { directory.appendingPathComponent(Self.digest(Data(id.utf8)) + ".draft") }
    private func assertOwned(_ url: URL) throws {
        guard url.isFileURL, url.deletingLastPathComponent().resolvingSymlinksInPath() == directory.resolvingSymlinksInPath() else {
            throw CocoaError(.fileReadNoPermission)
        }
    }
    private func prepareDirectory() throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    }
    private static func digest(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }
}
