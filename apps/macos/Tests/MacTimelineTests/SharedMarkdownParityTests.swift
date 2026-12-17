import AppKit
import XCTest
import CorptieConversation
@testable import CorptieMac

/// The pre-extraction formatter with the existing adaptive foreground palette
/// remains an independent oracle for non-math attributed runs.
@MainActor
final class SharedMarkdownParityTests: XCTestCase {
    func testEveryAttributedRunMatchesPreExtractionRenderer() {
        let fixtures = [
            "", "Hello 你好 👨‍👩‍👧‍👦\nsecond line",
            "**bold** *italic* ***both*** ~~removed~~ `code`",
            "# Heading\n## 标题\n###### Small\n> quote\n---",
            "- one\n  - nested **bold**\n1. first\n  23) next",
            "```swift\nlet x = \"**literal**\"\n```\nnext",
            "~~~\ncode\n~~~", "[Source](/tmp/File.swift:42:7) [web](https://example.com)",
            String(repeating: "verylonghash", count: 120)
        ]
        let styles: [(AppKitChatTimelineRow.NativeStyle, MessageMarkdown.Style)] = [
            (.user, .user), (.agent, .agent), (.process, .process)
        ]
        for text in fixtures {
            for (native, shared) in styles {
                let expected = FrozenPreExtractionMarkdown.make(text: text, style: native)
                let actual = MessageMarkdown.make(text: text, style: shared)
                // Retain the independent oracle for every run, including code
                // metrics. Only these two tokens in the Swift fixture change color.
                let normalized = NSMutableAttributedString(attributedString: expected)
                if shared != .process, text.hasPrefix("```swift\n") {
                    for (token, color) in [("let", NSColor.systemPurple), ("\"**literal**\"", NSColor.systemRed)] {
                        let range = (normalized.string as NSString).range(of: token)
                        guard range.location != NSNotFound else { return XCTFail("Missing code token \(token)") }
                        normalized.addAttribute(.foregroundColor, value: color, range: range)
                    }
                }
                if shared != .process, (text.hasSuffix("```") || text.hasSuffix("~~~")),
                   normalized.string.hasSuffix("\n") {
                    // The frozen renderer emitted a newline for the invisible
                    // closing fence, creating an extra empty final line.
                    normalized.deleteCharacters(in: NSRange(location: normalized.length - 1, length: 1))
                }
                if shared != .process, normalized.length > 0 {
                    let source = normalized.string as NSString
                    for (index, leading) in [(0, true), (normalized.length - 1, false)] {
                        let range = source.paragraphRange(for: NSRange(location: index, length: 0))
                        let paragraph = (normalized.attribute(.paragraphStyle, at: index, effectiveRange: nil)
                            as? NSParagraphStyle)?.mutableCopy() as? NSMutableParagraphStyle ?? NSMutableParagraphStyle()
                        if leading { paragraph.paragraphSpacingBefore = 0 }
                        else { paragraph.paragraphSpacing = 0 }
                        normalized.addAttribute(.paragraphStyle, value: paragraph, range: range)
                    }
                }
                // Prose line breaking intentionally differs from the frozen
                // character-wrap renderer; all other attributed semantics match.
                let comparable = NSMutableAttributedString(attributedString: actual)
                actual.enumerateAttribute(.paragraphStyle, in: NSRange(location: 0, length: actual.length)) { value, range, _ in
                    guard let paragraph = (value as? NSParagraphStyle)?.mutableCopy() as? NSMutableParagraphStyle else { return }
                    paragraph.lineBreakMode = .byCharWrapping
                    comparable.addAttribute(.paragraphStyle, value: paragraph, range: range)
                }
                XCTAssertTrue(comparable.isEqual(to: normalized), "Changed attributed runs: \(text)")
            }
        }
    }
}

@MainActor
private enum FrozenPreExtractionMarkdown {
    private static let unorderedListItemRegex = try! NSRegularExpression(pattern: #"^(\s*)[-+*]\s+(.+)$"#)
    private static let orderedListItemRegex = try! NSRegularExpression(pattern: #"^(\s*)(\d+)[.)]\s+(.+)$"#)

    static func make(
        text: String,
        style: AppKitChatTimelineRow.NativeStyle
    ) -> NSAttributedString {
        let baseFont: NSFont = switch style {
        case .user, .agent: .systemFont(ofSize: 11, weight: .medium)
        case .process: .systemFont(ofSize: 10.5, weight: .semibold)
        }
        let color = style == .user
            ? MessageTextCardPalette.userNativeForeground
            : NSColor.labelColor
        guard style != .process else {
            return NSAttributedString(string: text, attributes: [.font: baseFont, .foregroundColor: color])
        }

        let attributed = NSMutableAttributedString()
        var inCodeFence = false
        let lines = text.components(separatedBy: "\n")
        for (index, sourceLine) in lines.enumerated() {
            let line = sourceLine.trimmingCharacters(in: .whitespaces)
            if line.hasPrefix("```") || line.hasPrefix("~~~") {
                inCodeFence.toggle()
            } else if inCodeFence {
                attributed.append(blockLine(
                    sourceLine,
                    font: .monospacedSystemFont(ofSize: 12, weight: .regular),
                    color: color,
                    backgroundColor: .quaternaryLabelColor,
                    headIndent: 8,
                    tailIndent: -8
                ))
            } else if let heading = heading(in: sourceLine) {
                attributed.append(blockLine(
                    heading.text,
                    baseFont: .systemFont(
                        ofSize: max(14, 21 - CGFloat(heading.level * 2)),
                        weight: .bold
                    ),
                    color: color,
                    paragraphSpacingBefore: heading.level == 1 ? 8 : 5,
                    paragraphSpacing: 4
                ))
            } else if let listItem = unorderedListItem(in: sourceLine) {
                attributed.append(blockLine(
                    "\(String(repeating: "  ", count: listItem.depth))•  \(listItem.text)",
                    baseFont: baseFont,
                    color: color,
                    headIndent: CGFloat(listItem.depth * 14),
                    firstLineHeadIndent: CGFloat(listItem.depth * 14)
                ))
            } else if let listItem = orderedListItem(in: sourceLine) {
                attributed.append(blockLine(
                    "\(String(repeating: "  ", count: listItem.depth))\(listItem.ordinal).  \(listItem.text)",
                    baseFont: baseFont,
                    color: color,
                    headIndent: CGFloat(listItem.depth * 14),
                    firstLineHeadIndent: CGFloat(listItem.depth * 14)
                ))
            } else if let quote = blockQuote(in: sourceLine) {
                attributed.append(blockLine(
                    "│  \(quote)",
                    baseFont: baseFont,
                    color: .secondaryLabelColor,
                    headIndent: 8,
                    firstLineHeadIndent: 0
                ))
            } else if isThematicBreak(sourceLine) {
                attributed.append(blockLine("────────", baseFont: baseFont, color: .separatorColor))
            } else {
                attributed.append(blockLine(sourceLine, baseFont: baseFont, color: color))
            }
            if index < lines.count - 1, !(line.hasPrefix("```") || line.hasPrefix("~~~")) {
                attributed.append(NSAttributedString(string: "\n", attributes: [.font: baseFont]))
            }
        }
        return attributed
    }

    private static func blockLine(
        _ text: String,
        baseFont: NSFont? = nil,
        font: NSFont? = nil,
        color: NSColor,
        backgroundColor: NSColor? = nil,
        headIndent: CGFloat = 0,
        firstLineHeadIndent: CGFloat? = nil,
        tailIndent: CGFloat = 0,
        paragraphSpacingBefore: CGFloat = 0,
        paragraphSpacing: CGFloat = 0
    ) -> NSAttributedString {
        let effectiveFont = font ?? baseFont ?? .systemFont(ofSize: 13)
        let attributed: NSMutableAttributedString
        if font == nil,
           let parsed = try? AttributedString(
               markdown: text,
               options: .init(
                   interpretedSyntax: .inlineOnlyPreservingWhitespace,
                   failurePolicy: .returnPartiallyParsedIfPossible
               )
           ) {
            attributed = NSMutableAttributedString(parsed)
        } else {
            attributed = NSMutableAttributedString(string: text)
        }
        let fullRange = NSRange(location: 0, length: attributed.length)
        attributed.addAttributes([.font: effectiveFont, .foregroundColor: color], range: fullRange)
        if let backgroundColor {
            attributed.addAttribute(.backgroundColor, value: backgroundColor, range: fullRange)
        }
        let paragraphStyle = NSMutableParagraphStyle()
        paragraphStyle.headIndent = headIndent
        paragraphStyle.firstLineHeadIndent = firstLineHeadIndent ?? headIndent
        paragraphStyle.tailIndent = tailIndent
        paragraphStyle.paragraphSpacingBefore = paragraphSpacingBefore
        paragraphStyle.paragraphSpacing = paragraphSpacing
        // Chat messages regularly contain URLs, hashes, file paths, and model
        // identifiers with no whitespace. Word wrapping lets those runs escape
        // the fixed card width; character wrapping preserves the card boundary.
        paragraphStyle.lineBreakMode = .byCharWrapping
        attributed.addAttribute(.paragraphStyle, value: paragraphStyle, range: fullRange)
        let inlineIntentKey = NSAttributedString.Key("NSInlinePresentationIntent")
        attributed.enumerateAttribute(inlineIntentKey, in: fullRange) { value, range, _ in
            guard let rawIntent = value as? NSNumber else { return }
            let intent = rawIntent.intValue
            let isCode = intent & 4 != 0
            let isStrong = intent & 2 != 0
            let isEmphasized = intent & 1 != 0
            let isStrikethrough = intent & 64 != 0
            let font: NSFont
            if isCode {
                font = .monospacedSystemFont(ofSize: effectiveFont.pointSize, weight: isStrong ? .bold : .regular)
            } else {
                let weighted = isStrong
                    ? NSFont.systemFont(ofSize: effectiveFont.pointSize, weight: .bold)
                    : effectiveFont
                font = isEmphasized
                    ? NSFontManager.shared.convert(weighted, toHaveTrait: .italicFontMask)
                    : weighted
            }
            attributed.addAttribute(.font, value: font, range: range)
            if isStrikethrough {
                attributed.addAttribute(.strikethroughStyle, value: NSUnderlineStyle.single.rawValue, range: range)
            }
        }
        return attributed
    }

    private static func heading(in line: String) -> (level: Int, text: String)? {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        let markerCount = trimmed.prefix(while: { $0 == "#" }).count
        guard (1...6).contains(markerCount),
              trimmed.dropFirst(markerCount).first == " " else { return nil }
        return (markerCount, String(trimmed.dropFirst(markerCount + 1)))
    }

    private static func unorderedListItem(in line: String) -> (depth: Int, text: String)? {
        matchListItem(in: line, regex: unorderedListItemRegex).map { ($0.depth, $0.text) }
    }

    private static func orderedListItem(in line: String) -> (depth: Int, ordinal: String, text: String)? {
        guard let match = orderedListItemRegex.firstMatch(in: line, range: NSRange(line.startIndex..., in: line)),
              let indentRange = Range(match.range(at: 1), in: line),
              let ordinalRange = Range(match.range(at: 2), in: line),
              let textRange = Range(match.range(at: 3), in: line) else { return nil }
        return (String(line[indentRange]).count / 2, String(line[ordinalRange]), String(line[textRange]))
    }

    private static func matchListItem(in line: String, regex: NSRegularExpression) -> (depth: Int, text: String)? {
        guard let match = regex.firstMatch(in: line, range: NSRange(line.startIndex..., in: line)),
              let indentRange = Range(match.range(at: 1), in: line),
              let textRange = Range(match.range(at: 2), in: line) else { return nil }
        return (String(line[indentRange]).count / 2, String(line[textRange]))
    }

    private static func blockQuote(in line: String) -> String? {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard trimmed.hasPrefix(">") else { return nil }
        return String(trimmed.dropFirst().drop(while: { $0 == " " }))
    }

    private static func isThematicBreak(_ line: String) -> Bool {
        let compact = line.filter { !$0.isWhitespace }
        return compact.count >= 3 && (Set(compact) == ["-"] || Set(compact) == ["*"] || Set(compact) == ["_"])
    }
}
