import AppKit

/// Integrate attachments with AppKit's paste negotiation. Text remains plain
/// text; image data goes to the composer attachment importer, not text storage.
class ComposerPasteTextView: NSTextView {
    var onPasteImages: ((NSPasteboard) -> Bool)?
    var onDropAttachments: ((ComposerAttachmentInput) -> Void)? {
        didSet {
            if (oldValue == nil) != (onDropAttachments == nil) { updateDragTypeRegistration() }
        }
    }

    override func updateDragTypeRegistration() {
        super.updateDragTypeRegistration()
        if isEditable, onDropAttachments != nil {
            registerForDraggedTypes(Self.imagePasteTypes)
        }
    }

    func acceptsAttachmentDrop(_ board: NSPasteboard) -> Bool {
        isEditable && onDropAttachments != nil && board.availableType(from: Self.imagePasteTypes) != nil
    }

    override func draggingEntered(_ sender: any NSDraggingInfo) -> NSDragOperation {
        guard acceptsAttachmentDrop(sender.draggingPasteboard) else { return super.draggingEntered(sender) }
        return sender.draggingSourceOperationMask.intersection(.copy)
    }

    override func draggingUpdated(_ sender: any NSDraggingInfo) -> NSDragOperation {
        guard acceptsAttachmentDrop(sender.draggingPasteboard) else { return super.draggingUpdated(sender) }
        return sender.draggingSourceOperationMask.intersection(.copy)
    }

    override func prepareForDragOperation(_ sender: any NSDraggingInfo) -> Bool {
        guard acceptsAttachmentDrop(sender.draggingPasteboard) else { return super.prepareForDragOperation(sender) }
        return sender.draggingSourceOperationMask.contains(.copy)
    }

    override func performDragOperation(_ sender: any NSDraggingInfo) -> Bool {
        let board = sender.draggingPasteboard
        guard acceptsAttachmentDrop(board) else { return super.performDragOperation(sender) }
        return receiveAttachmentDrop(board)
    }

    func receiveAttachmentDrop(_ board: NSPasteboard) -> Bool {
        guard acceptsAttachmentDrop(board), let input = ComposerAttachmentInput.drop(board) else { return false }
        onDropAttachments?(input)
        return true
    }

    private var routingPaste = false
    private var suppressImagePaste = false
    // Overridable for command-level tests without touching the user's clipboard.
    var imagePasteboard: NSPasteboard { .general }

    private static let imagePasteTypes: [NSPasteboard.PasteboardType] =
        [.png, .tiff, .fileURL, ComposerImagePasteboard.legacyFileType]
            + NSImage.imageTypes.map { NSPasteboard.PasteboardType($0) }

    override func paste(_ sender: Any?) {
        guard isEditable else { return }
        if routingPaste || suppressImagePaste { super.paste(sender); return }
        ComposerImagePasteboard.diagnoseCommand(imagePasteboard)
        routingPaste = true
        defer { routingPaste = false }
        if pasteMessageImages(from: imagePasteboard) { return }
        super.paste(sender)
    }

    private func pasteMessageImages(from board: NSPasteboard) -> Bool {
        guard onPasteImages?(board) == true else { return false }
        if board.types?.contains(MessageClipboard.mixedMessage) == true,
           let text = board.string(forType: .string), !text.isEmpty {
            insertText(text, replacementRange: selectedRange())
        }
        return true
    }

    override func pasteAsPlainText(_ sender: Any?) {
        guard isEditable else { return }
        suppressImagePaste = true
        defer { suppressImagePaste = false }
        super.pasteAsPlainText(sender)
    }

    override var readablePasteboardTypes: [NSPasteboard.PasteboardType] {
        var types = super.readablePasteboardTypes
        for type in Self.imagePasteTypes where !types.contains(type) { types.append(type) }
        return types
    }

    func canImportImages(from pasteboard: NSPasteboard) -> Bool {
        // Metadata only: menu validation must not decode a screenshot or write
        // attachments, and must respect a non-editable input field.
        isEditable && !suppressImagePaste && onPasteImages != nil && ComposerImagePasteboard.hasCandidate(in: pasteboard)
    }

    override func validateUserInterfaceItem(_ item: any NSValidatedUserInterfaceItem) -> Bool {
        if item.action == #selector(NSText.paste(_:)), canImportImages(from: .general) { return true }
        return super.validateUserInterfaceItem(item)
    }

    override func preferredPasteboardType(from availableTypes: [NSPasteboard.PasteboardType],
        restrictedToTypesFrom allowedTypes: [NSPasteboard.PasteboardType]?) -> NSPasteboard.PasteboardType? {
        if isEditable, !suppressImagePaste, onPasteImages != nil,
           let type = Self.imagePasteTypes.first(where: {
               availableTypes.contains($0) && (allowedTypes == nil || allowedTypes!.contains($0))
           }) { return type }
        return super.preferredPasteboardType(from: availableTypes, restrictedToTypesFrom: allowedTypes)
    }

    override func readSelection(from pasteboard: NSPasteboard, type: NSPasteboard.PasteboardType) -> Bool {
        if !routingPaste, !suppressImagePaste, isEditable,
           Self.imagePasteTypes.contains(type) || ComposerImagePasteboard.isImageType(type) || type == .rtfd || type == .html,
           pasteMessageImages(from: pasteboard) { return true }
        return super.readSelection(from: pasteboard, type: type)
    }
}
