#if os(macOS)
import AppKit

/// Only immutable attributed values cross isolation. The actor never receives
/// the displayed NSTextStorage, a text view, or a live attachment.
public actor ConversationTextMeasurement {
    /// Each mounted timeline owns its workspaces. Independent windows can
    /// measure concurrently without sharing a TextKit object graph.
    public init() {}

    public final class Source: Sendable {
        fileprivate let value: AttributedString
        fileprivate let length: Int

        @MainActor public init?(_ text: NSAttributedString) {
            guard text.length > 0, text.length <= 200_000 else { return nil }
            var attachment = false
            text.enumerateAttribute(.attachment, in: NSRange(location: 0, length: text.length)) { value, _, stop in
                if value != nil { attachment = true; stop.pointee = true }
            }
            guard !attachment, let snapshot = try? AttributedString(text, including: \.appKit) else { return nil }
            value = snapshot
            length = text.length
        }
    }

    public struct Request: Sendable {
        let source: Source
        let width: CGFloat
        public init(_ source: Source, width: CGFloat) {
            self.source = source
            self.width = max(1, width)
        }
    }

    private final class Workspace {
        let source: Source
        let storage: NSTextStorage
        let manager = NSLayoutManager()
        let container = NSTextContainer(containerSize: NSSize(width: 1, height: CGFloat.greatestFiniteMagnitude))
        var lastUse: UInt64 = 0
        var previous: (width: CGFloat, height: CGFloat)?
        var current: (width: CGFloat, height: CGFloat)?

        init(source: Source) {
            self.source = source
            storage = NSTextStorage(attributedString: NSAttributedString(source.value))
            manager.backgroundLayoutEnabled = false
            manager.usesFontLeading = true
            container.lineFragmentPadding = 0
            container.widthTracksTextView = false
            container.heightTracksTextView = false
            container.lineBreakMode = .byWordWrapping
            manager.addTextContainer(container)
            storage.addLayoutManager(manager)
        }

        func height(width: CGFloat) -> CGFloat {
            if let current, current.width == width { return current.height }
            if let previous, previous.width == width { return previous.height }
            container.containerSize = NSSize(width: width, height: .greatestFiniteMagnitude)
            manager.ensureLayout(for: container)
            let height = ceil(manager.usedRect(for: container).height)
            previous = current
            current = (width, height)
            return height
        }
    }

    private var workspaces: [ObjectIdentifier: Workspace] = [:]
    private var retainedCharacters = 0
    private var sequence: UInt64 = 0

    private func measure(_ request: Request) -> CGFloat {
        let key = ObjectIdentifier(request.source)
        let workspace: Workspace
        if let cached = workspaces[key] {
            workspace = cached
        } else {
            workspace = Workspace(source: request.source)
            workspaces[key] = workspace
            retainedCharacters += request.source.length
        }
        sequence &+= 1
        workspace.lastUse = sequence
        while workspaces.count > 192 || retainedCharacters > 200_000 {
            guard let oldest = workspaces.min(by: { $0.value.lastUse < $1.value.lastUse }) else { break }
            workspaces.removeValue(forKey: oldest.key)
            retainedCharacters -= oldest.value.source.length
        }
        return workspace.height(width: request.width)
    }

    public func heights(for requests: [Request]) async -> [CGFloat] {
        var result: [CGFloat] = []
        result.reserveCapacity(requests.count)
        for (index, request) in requests.enumerated() {
            if index > 0, index.isMultiple(of: 16) { await Task.yield() }
            if Task.isCancelled { return [] }
            result.append(autoreleasepool { measure(request) })
        }
        return result
    }
}
#endif
