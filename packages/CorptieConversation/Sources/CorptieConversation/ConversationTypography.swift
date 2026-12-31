import Foundation

/// Immutable reading metrics. No state observation, persistence or cache keys.
public struct ConversationTypography: Hashable, Sendable {
    private enum Layout: Hashable, Sendable { case classic, reading, chat, commentary }
    private let layout: Layout
    public var isReading: Bool { layout != .classic }
    var isChat: Bool { layout == .chat }
    var isCommentary: Bool { layout == .commentary }
    public let bodySize: CGFloat
    public let userBodySize: CGFloat
    public static let classic = Self(layout: .classic, bodySize: 11, userBodySize: 11)
    public static let codexReading = Self(layout: .reading, bodySize: 14, userBodySize: 14)
    public static func chat(bodySize: CGFloat) -> Self {
        Self(layout: .chat, bodySize: bodySize, userBodySize: bodySize)
    }
    public static func commentary(bodySize: CGFloat) -> Self {
        Self(layout: .commentary, bodySize: bodySize, userBodySize: bodySize)
    }
    // Quotes and fenced code share the smaller block font. Inline code
    // keeps the surrounding prose size.
    var chatBlockSize: CGFloat { (bodySize * 14 / 17).rounded() }
    public var codeSize: CGFloat { isChat ? chatBlockSize : (isReading ? 13 : 12) }
    public var proseLineHeightMultiple: CGFloat {
        switch layout {
        case .reading: 1.625
        case .commentary: 20 / 14
        case .classic, .chat: 1
        }
    }
    public var lineSpacing: CGFloat { layout == .reading ? 4 : 0 }
    public var paragraphSpacing: CGFloat { layout == .reading ? 10 : 0 }
    public var rowInset: CGFloat { isReading ? 6 : MessageCardMetrics.rowInset }
    public var table: Self { isReading ? .codexReading : self }
    public func body(for style: MessageMarkdown.Style) -> Self {
        Self(layout: layout, bodySize: bodySize(for: style), userBodySize: userBodySize)
    }
    public func headingSize(level: Int) -> CGFloat {
        guard isReading else { return max(14, 21 - CGFloat(level * 2)) }
        let size: CGFloat = [22, 19, 17, 16, 16, 16][min(5, max(0, level - 1))]
        return isChat ? max(size, bodySize) : size
    }
    public func bodySize(for style: MessageMarkdown.Style) -> CGFloat {
        style == .process ? 10.5 : (style == .user ? userBodySize : bodySize)
    }
}

public extension ConversationSkin {
    func typography(for role: ConversationSurfaceRole) -> ConversationTypography {
        switch role {
        case .user, .assistant: return .codexReading
        default: return .classic
        }
    }
}
