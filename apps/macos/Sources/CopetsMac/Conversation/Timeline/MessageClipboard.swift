import AppKit
import CorptieConversation
import ImageIO
import UniformTypeIdentifiers

extension AppKitChatTimelineRow {
    var canCopyMessage: Bool {
        !images.isEmpty || (isExpanded && !processSteps.isEmpty) || copyText.unicodeScalars.contains { !CharacterSet.whitespacesAndNewlines.contains($0) }
    }
}

@MainActor
enum MessageClipboard {
    static let mixedMessage = NSPasteboard.PasteboardType("com.corptie.message-with-images")
    private static var pending: Task<Void, Never>?

    /// The viewer displays a downsampled bitmap. Publish the selected original only.
    static func copyImage(_ bytes: Data, to board: NSPasteboard = .general) throws {
        guard let source = CGImageSourceCreateWithData(bytes as CFData, nil),
              CGImageSourceGetCount(source) > 0, let identifier = CGImageSourceGetType(source),
              let type = UTType(identifier as String), type.conforms(to: .image) else {
            throw CocoaError(.fileReadCorruptFile)
        }
        pending?.cancel()
        board.clearContents()
        guard board.setData(bytes, forType: .init(type.identifier)) else { throw CocoaError(.fileWriteUnknown) }
    }

    static func copy(_ row: AppKitChatTimelineRow, onSuccess: (@MainActor () -> Void)? = nil) {
        pending?.cancel()
        let board = NSPasteboard.general
        let text = MessageImageGalleryLayout.bodyText(row.copyText, hasImages: !row.images.isEmpty)
        let images = row.images
        if images.isEmpty {
            board.clearContents()
            if board.setString(text, forType: .string) { onSuccess?() }
            pending = nil
            return
        }

        let revision = board.changeCount
        pending = Task {
            do {
                var originals: [Data] = []
                for image in images {
                    try Task.checkCancellation()
                    guard let url = image.displayURL else { throw URLError(.badURL) }
                    originals.append(try await ChatTimelineImageLoader.shared.data(for: url, pin: image.pin))
                }
                let payload = try await Task.detached(priority: .userInitiated) {
                    try encode(text: text, images: originals)
                }.value
                guard !Task.isCancelled, board.changeCount == revision else { return }
                try publish(payload, text: text, to: board)
                onSuccess?()
            } catch {
                guard !Task.isCancelled, board.changeCount == revision else { return }
                NSApp.presentError(error)
            }
        }
    }

    struct Payload: Sendable {
        let document: Data
        let singleImage: Data?
        let singleType: String?
    }

    nonisolated static func encode(text: String, images: [Data]) throws -> Payload {
        let message = NSMutableAttributedString(string: text)
        var singleType: String?
        for (index, bytes) in images.enumerated() {
            guard let source = CGImageSourceCreateWithData(bytes as CFData, nil),
                  CGImageSourceGetCount(source) > 0, let identifier = CGImageSourceGetType(source),
                  let type = UTType(identifier as String), let ext = type.preferredFilenameExtension else {
                throw CocoaError(.fileReadCorruptFile)
            }
            let wrapper = FileWrapper(regularFileWithContents: bytes)
            wrapper.preferredFilename = "image-\(index + 1).\(ext)"
            if message.length > 0 { message.append(NSAttributedString(string: "\n")) }
            message.append(NSAttributedString(attachment: NSTextAttachment(fileWrapper: wrapper)))
            if images.count == 1 { singleType = type.identifier }
        }
        let data = try message.data(from: NSRange(location: 0, length: message.length),
                                    documentAttributes: [.documentType: NSAttributedString.DocumentType.rtfd])
        return Payload(document: data, singleImage: images.count == 1 ? images.first : nil, singleType: singleType)
    }

    static func publish(_ payload: Payload, text: String, to board: NSPasteboard) throws {
        let item = NSPasteboardItem()
        item.setData(payload.document, forType: .rtfd)
        if !text.isEmpty { item.setString(text, forType: .string) }
        item.setData(Data(), forType: mixedMessage)
        if let bytes = payload.singleImage, let type = payload.singleType {
            item.setData(bytes, forType: .init(type))
        }
        board.clearContents()
        guard board.writeObjects([item]) else { throw CocoaError(.fileWriteUnknown) }
    }
}
