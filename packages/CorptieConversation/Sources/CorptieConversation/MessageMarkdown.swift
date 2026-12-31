import Foundation
#if canImport(AppKit)
import AppKit
private typealias MessageFont = NSFont
private typealias MessageColor = NSColor
#else
import UIKit
private typealias MessageFont = UIFont
private typealias MessageColor = UIColor
#endif

/// One Markdown implementation for both clients; only native fonts/colors differ.
public enum MessageMarkdown {
    public enum Style: Hashable, Sendable { case user, agent, process }

    /// A renderer and its line cache are confined to one synchronous parse.
    /// Only immutable copies of finished runs can outlive a parse.
    struct Renderer {
        let formula: (MessageMath.Formula, Bool, ConversationTypography) -> NSAttributedString?
        var lines: LineCache?
        @MainActor static var native: Self {
            Self { MessageMathRenderer.attributed($0, user: $1, typography: $2) }
        }
    }

    final class LineCache {
        struct Key: Hashable {
            let source: String
            let code: Bool
            let highlight: Bool
            let style: Style
            let typography: ConversationTypography
        }
        private var runs: [Key: NSAttributedString] = [:]
        private var characters = 0
        private(set) var hits = 0

        subscript(key: Key) -> NSAttributedString? {
            get {
                if let run = runs[key] { hits += 1; return run }
                return nil
            }
            set {
                guard let newValue, newValue.length <= 8192, key.source.utf16.count <= 8192,
                      !newValue.string.contains("\u{fffc}") else { return }
                if runs.count >= 1024 || characters + key.source.utf16.count > 64 * 1024 {
                    runs.removeAll(keepingCapacity: true)
                    characters = 0
                }
                characters += key.source.utf16.count
                runs[key] = newValue
            }
        }
    }
    private static let unorderedListItemRegex = try! NSRegularExpression(pattern: #"^(\s*)[-+*]\s+(.+)$"#)
    private static let orderedListItemRegex = try! NSRegularExpression(pattern: #"^(\s*)(\d+)[.)]\s+(.+)$"#)

    /// Native selection copies the original LaTeX rather than an object-replacement
    /// character. Returning nil preserves the host's normal rich-text copy path.
    public static func mathCopyText(from text: NSAttributedString) -> String? {
        var replacements: [(NSRange, String)] = []
        text.enumerateAttribute(.attachment, in: NSRange(location: 0, length: text.length)) { value, range, _ in
            if let math = value as? MessageMathAttachment { replacements.append((range, math.source)) }
        }
        guard !replacements.isEmpty else { return nil }
        let result = NSMutableString(string: text.string)
        for (range, source) in replacements.reversed() { result.replaceCharacters(in: range, with: source) }
        return result as String
    }

    /// Hosts' attributed-text caches must budget retained formula images too,
    /// not just the one-character attachment placeholder.
    public static func mathImageCost(in text: NSAttributedString) -> Int {
        guard text.string.contains("\u{fffc}") else { return 0 }
        var cost = 0
        text.enumerateAttribute(.attachment, in: NSRange(location: 0, length: text.length)) { value, _, _ in
            if let math = value as? MessageMathAttachment, let image = math.image {
                cost += Int(image.size.width * image.size.height * 32) + 1024
            }
        }
        return cost
    }

    @MainActor public static func make(
        text: String,
        style: Style,
        rendersMath: Bool = true,
        boundary: MessageTextBoundary = .both,
        typography: ConversationTypography = .classic
    ) -> NSAttributedString {
        render(text: text, style: style, rendersMath: rendersMath, boundary: boundary,
               typography: typography, renderer: .native)
    }

    static func render(text: String, style: Style, rendersMath: Bool = true,
                       boundary: MessageTextBoundary, typography: ConversationTypography,
                       renderer: Renderer) -> NSAttributedString {
        guard style != .process else { return makeMarkdown(text: text, style: style, rendersMath: false, renderer: renderer) }
        let result = NSMutableAttributedString(string: "")
        for block in MessageMath.blocks(messageSource(text, boundary: boundary)) {
            switch block {
            case .text(let text): result.append(makeMarkdown(text: text, style: style, rendersMath: rendersMath, typography: typography, renderer: renderer))
            case .formula(let formula):
                let rendered = rendersMath ? renderer.formula(formula, style == .user, typography) : nil
                let paragraph = NSMutableParagraphStyle()
                paragraph.lineBreakMode = .byCharWrapping
                result.append(rendered ?? NSAttributedString(string: formula.source, attributes: [
                        .font: MessageFont.monospacedSystemFont(ofSize: typography.codeSize, weight: .regular),
                        .foregroundColor: style == .user ? MessageTextCardPalette.userNativeForeground : secondaryText,
                        .paragraphStyle: paragraph]))
            }
        }
        normalizeParagraphEdges(result, boundary: boundary)
        return result
    }

    /// Trim blank *lines*, not characters: indentation, hard-break spaces and
    /// blank lines inside fenced code are content. An unfinished fence keeps
    /// its trailing whitespace while a reply is streaming.
    private static func messageSource(_ text: String, boundary: MessageTextBoundary) -> String {
        let lines = text.components(separatedBy: "\n")
        var first = 0
        var end = lines.count
        if boundary.contains(.start) {
            while first < end, lines[first].trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { first += 1 }
        }
        if boundary.contains(.end) {
            var fence: (Character, Int)?
            for line in lines[first..<end] {
                let value = line.trimmingCharacters(in: .whitespacesAndNewlines)
                guard let marker = value.first, marker == "`" || marker == "~" else { continue }
                let length = value.prefix(while: { $0 == marker }).count
                guard length >= 3 else { continue }
                if let active = fence {
                    if active.0 == marker, length >= active.1,
                       value.dropFirst(length).allSatisfy(\.isWhitespace) { fence = nil }
                } else { fence = (marker, length) }
            }
            if fence == nil {
                while end > first, lines[end - 1].trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { end -= 1 }
            }
        }
        return lines[first..<end].joined(separator: "\n")
    }

    private static func normalizeParagraphEdges(_ text: NSMutableAttributedString, boundary: MessageTextBoundary) {
        guard text.length > 0 else { return }
        let source = text.string as NSString
        for (enabled, index, leading) in [
            (boundary.contains(.start), 0, true),
            (boundary.contains(.end), text.length - 1, false)
        ] where enabled {
            let range = source.paragraphRange(for: NSRange(location: index, length: 0))
            let style = (text.attribute(.paragraphStyle, at: index, effectiveRange: nil)
                as? NSParagraphStyle)?.mutableCopy() as? NSMutableParagraphStyle ?? NSMutableParagraphStyle()
            if leading { style.paragraphSpacingBefore = 0 }
            else { style.paragraphSpacing = 0 }
            text.addAttribute(.paragraphStyle, value: style, range: range)
        }
    }

    // Preserve the exact code and monospace metrics. Only add colors for
    // recognized fences. Quoted strings consume comment markers inside them.
    private static let codeTokens = try! NSRegularExpression(
        pattern: #"(//.*$|#\s.*$)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|\b(let|var|func|def|class|struct|enum|import|from|return|guard|if|else|for|in|while|switch|case|async|await|try|throw|const|function|new|true|false|null|nil|None|True|False)\b|\b[0-9]+(?:\.[0-9]+)?\b"#)

    private static func makeMarkdown(text: String, style: Style, rendersMath: Bool = true, typography: ConversationTypography = .classic, renderer: Renderer) -> NSAttributedString {
        let baseFont: MessageFont = switch style {
        case .user: .systemFont(ofSize: typography.bodySize(for: style), weight: typography.isReading ? .regular : .medium)
        case .agent: .systemFont(ofSize: typography.bodySize(for: style), weight: typography.isReading ? .regular : .medium)
        case .process: .systemFont(ofSize: 10.5, weight: .semibold)
        }
        let color = switch style {
        case .user: MessageTextCardPalette.userNativeForeground
        case .agent where typography.isCommentary: secondaryText.withAlphaComponent(0.7)
        default: secondaryText
        }
        guard style != .process else {
            return NSAttributedString(string: text, attributes: [.font: baseFont, .foregroundColor: color])
        }

        let attributed = NSMutableAttributedString(string: "")
        var inCodeFence = false
        var highlight = false
        let lines = text.components(separatedBy: "\n")
        var hasRenderedLine = false
        var previousWasBlank = false
        var previousWasCode = false
        for sourceLine in lines {
            let line = sourceLine.trimmingCharacters(in: .whitespaces)
            if line.hasPrefix("```") || line.hasPrefix("~~~") {
                inCodeFence.toggle()
                let language = line.dropFirst(3).trimmingCharacters(in: .whitespaces).lowercased()
                highlight = inCodeFence && ["swift", "python", "py", "js", "javascript", "ts", "typescript", "json"].contains(language)
                continue
            }
            if hasRenderedLine {
                if previousWasBlank {
                    // Preserve character offsets across skins without counting
                    // an empty source paragraph as another full-size text line.
                    let paragraph = NSMutableParagraphStyle()
                    // Zero means unlimited in TextKit. Keep the source separator
                    // selectable while giving its empty line no visible height.
                    paragraph.maximumLineHeight = 0.001
                    paragraph.lineBreakMode = .byCharWrapping
                    attributed.append(NSAttributedString(string: "\n", attributes: [
                        .font: MessageFont.systemFont(ofSize: 1), .paragraphStyle: paragraph]))
                } else {
                    let separatorFont = typography.isReading && previousWasCode
                        ? MessageFont.monospacedSystemFont(ofSize: typography.codeSize, weight: .regular) : baseFont
                    attributed.append(NSAttributedString(string: "\n", attributes: [.font: separatorFont]))
                }
            }
            hasRenderedLine = true
            previousWasBlank = line.isEmpty && !inCodeFence
            previousWasCode = inCodeFence
            let key = LineCache.Key(source: sourceLine, code: inCodeFence, highlight: highlight, style: style, typography: typography)
            if let cached = renderer.lines?[key] {
                attributed.append(cached)
                continue
            }
            let start = attributed.length
            let displayLine = sourceLine
            if inCodeFence {
                attributed.append(blockLine(
                    sourceLine,
                    font: .monospacedSystemFont(ofSize: typography.codeSize, weight: .regular),
                    color: color,
                    backgroundColor: codeBackground,
                    headIndent: 8,
                    tailIndent: -8,
                    typography: typography
                ))
                if highlight {
                    codeTokens.enumerateMatches(in: sourceLine, range: NSRange(location: 0, length: sourceLine.utf16.count)) { match, _, _ in
                        guard let match else { return }
                        let tint: MessageColor
                        if match.range(at: 1).location != NSNotFound { tint = quoteColor }
                        else if match.range(at: 2).location != NSNotFound { tint = .systemRed }
                        else if match.range(at: 3).location != NSNotFound { tint = .systemPurple }
                        else { tint = .systemBlue }
                        attributed.addAttribute(.foregroundColor, value: tint,
                            range: NSRange(location: start + match.range.location, length: match.range.length))
                    }
                }
            } else if let heading = heading(in: displayLine) {
                attributed.append(blockLine(
                    heading.text,
                    baseFont: .systemFont(
                        ofSize: typography.headingSize(level: heading.level),
                        weight: typography.isReading ? .semibold : .bold
                    ),
                    color: color,
                    paragraphSpacingBefore: typography.isReading ? 14 : (heading.level == 1 ? 8 : 5),
                    paragraphSpacing: 4,
                    rendersMath: rendersMath, renderer: renderer, typography: typography, toleratesModelStrong: style == .agent, centersReadingLineBox: style == .user
                ))
            } else if let listItem = unorderedListItem(in: displayLine) {
                let marker = "•  "
                let indent = CGFloat(listItem.depth) * (typography.isReading ? 20 : 14)
                let hanging = typography.isReading ? (marker as NSString).size(withAttributes: [.font: baseFont]).width : 0
                attributed.append(blockLine(
                    "\(typography.isReading ? "" : String(repeating: "  ", count: listItem.depth))\(marker)\(listItem.text)",
                    baseFont: baseFont,
                    color: color,
                    headIndent: indent + hanging,
                    firstLineHeadIndent: indent,
                    rendersMath: rendersMath, renderer: renderer, typography: typography,
                    bodyParagraphSpacing: typography.isReading ? 4 : nil, toleratesModelStrong: style == .agent, centersReadingLineBox: style == .user
                ))
            } else if let listItem = orderedListItem(in: displayLine) {
                let marker = "\(listItem.ordinal).  "
                let indent = CGFloat(listItem.depth) * (typography.isReading ? 20 : 14)
                let hanging = typography.isReading ? (marker as NSString).size(withAttributes: [.font: baseFont]).width : 0
                attributed.append(blockLine(
                    "\(typography.isReading ? "" : String(repeating: "  ", count: listItem.depth))\(marker)\(listItem.text)",
                    baseFont: baseFont,
                    color: color,
                    headIndent: indent + hanging,
                    firstLineHeadIndent: indent,
                    rendersMath: rendersMath, renderer: renderer, typography: typography,
                    bodyParagraphSpacing: typography.isReading ? 4 : nil, toleratesModelStrong: style == .agent, centersReadingLineBox: style == .user
                ))
            } else if let quote = blockQuote(in: displayLine) {
                attributed.append(blockLine(
                    "│  \(quote)",
                    baseFont: typography.isChat ? .systemFont(ofSize: typography.chatBlockSize) : baseFont,
                    color: quoteColor,
                    headIndent: 8,
                    firstLineHeadIndent: 0,
                    rendersMath: rendersMath, renderer: renderer, typography: typography, toleratesModelStrong: style == .agent, centersReadingLineBox: style == .user
                ))
            } else if isThematicBreak(sourceLine) {
                attributed.append(blockLine("────────", baseFont: baseFont, color: separatorColor, typography: typography))
            } else {
                attributed.append(blockLine(line.isEmpty ? "" : displayLine, baseFont: baseFont, color: color, rendersMath: rendersMath, renderer: renderer, typography: typography,
                    bodyParagraphSpacing: 0, toleratesModelStrong: style == .agent, centersReadingLineBox: style == .user))
            }
            if let lines = renderer.lines, !sourceLine.contains("$"), !sourceLine.contains("\\") {
                lines[key] = attributed.attributedSubstring(from: NSRange(location: start, length: attributed.length - start))
            }
        }
        return attributed
    }

    /// Tolerate whitespace and punctuation beside model strong-emphasis delimiters without
    /// rewriting source payloads, escaped stars, or stars in inline code/URLs.
    private static func repairedStrongEmphasis(_ text: String, boundary: String) -> String {
        var index = text.startIndex
        var copied = text.startIndex
        var opening: Range<String.Index>?
        var codeTicks: Int?
        var destinationDepth = 0
        var result = ""
        while index < text.endIndex {
            let character = text[index]
            if character == "\\" {
                index = text.index(after: index)
                if index < text.endIndex { index = text.index(after: index) }
                continue
            }
            if character == "`" {
                let start = index
                while index < text.endIndex, text[index] == "`" { index = text.index(after: index) }
                let count = text.distance(from: start, to: index)
                if codeTicks == count { codeTicks = nil }
                else if codeTicks == nil { codeTicks = count }
                continue
            }
            if codeTicks != nil { index = text.index(after: index); continue }
            if destinationDepth > 0 {
                if character == "(" { destinationDepth += 1 }
                if character == ")" { destinationDepth -= 1 }
                index = text.index(after: index)
                continue
            }
            if character == "<", ["<https://", "<http://", "<mailto:"].contains(where: { text[index...].hasPrefix($0) }),
               let end = text[index...].firstIndex(of: ">") {
                index = text.index(after: end)
                continue
            }
            if text[index...].hasPrefix("](") {
                destinationDepth = 1
                index = text.index(index, offsetBy: 2)
                continue
            }
            guard character == "*" else { index = text.index(after: index); continue }
            let start = index
            while index < text.endIndex, text[index] == "*" { index = text.index(after: index) }
            guard text.distance(from: start, to: index) == 2 else { continue }
            if let previous = opening {
                let body = String(text[previous.upperBound..<start])
                let trimmed = body.trimmingCharacters(in: .whitespaces)
                if !trimmed.isEmpty {
                    result += text[copied..<previous.lowerBound] + "**" + boundary + trimmed + boundary + "**"
                    copied = index
                }
                opening = nil
            } else { opening = start..<index }
        }
        guard copied != text.startIndex else { return text }
        result += text[copied...]
        return result
    }

    private static func blockLine(
        _ text: String,
        baseFont: MessageFont? = nil,
        font: MessageFont? = nil,
        color: MessageColor,
        backgroundColor: MessageColor? = nil,
        headIndent: CGFloat = 0,
        firstLineHeadIndent: CGFloat? = nil,
        tailIndent: CGFloat = 0,
        paragraphSpacingBefore: CGFloat = 0,
        paragraphSpacing: CGFloat = 0,
        rendersMath: Bool = true,
        renderer: Renderer? = nil,
        typography: ConversationTypography = .classic,
        lineSpacing: CGFloat? = nil,
        bodyParagraphSpacing: CGFloat? = nil,
        toleratesModelStrong: Bool = false,
        centersReadingLineBox: Bool = false
    ) -> NSAttributedString {
        let effectiveFont = font ?? baseFont ?? .systemFont(ofSize: 13)
        let attributed: NSMutableAttributedString
        // Protect math from Markdown's backslash/underscore interpretation. Use
        // source-unique placeholders, replacing them only after inline parsing.
        let formulas = font == nil ? MessageMath.inline(text) : []
        var prepared = text
        var replacements: [(String, NSAttributedString)] = []
        for (index, item) in formulas.enumerated().reversed() {
            let token = "CORPTIEMATH\(index)PLACEHOLDER"
            guard !text.contains(token) else { continue }
            let rendered = rendersMath ? renderer?.formula(item.formula, color == MessageTextCardPalette.userNativeForeground, typography) : nil
            let value = rendered ?? NSAttributedString(string: item.formula.source)
            prepared.replaceSubrange(item.range, with: token)
            replacements.append((token, value))
        }
        // Alphanumeric sentinels let Foundation parse CJK punctuation-adjacent
        // strong spans. They are source-unique and removed before measurement,
        // selection or drawing; inline links and code still use the parser.
        var strongBoundary: String?
        if toleratesModelStrong, prepared.contains("**") {
            var token = "CORPTIESTRONGBOUNDARY"
            while prepared.contains(token) { token += "X" }
            prepared = repairedStrongEmphasis(prepared, boundary: token)
            strongBoundary = token
        }
        if font == nil,
           let parsed = try? AttributedString(
               markdown: prepared,
               options: .init(
                   interpretedSyntax: .inlineOnlyPreservingWhitespace,
                   failurePolicy: .returnPartiallyParsedIfPossible
               )
           ) {
            attributed = NSMutableAttributedString(parsed)
        } else {
            attributed = NSMutableAttributedString(string: prepared)
        }
        if let strongBoundary {
            attributed.mutableString.replaceOccurrences(of: strongBoundary, with: "", options: [],
                range: NSRange(location: 0, length: attributed.length))
        }
        for (token, value) in replacements {
            let range = (attributed.string as NSString).range(of: token)
            if range.location != NSNotFound { attributed.replaceCharacters(in: range, with: value) }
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
        paragraphStyle.paragraphSpacing = typography.isReading && font == nil ? max(paragraphSpacing, bodyParagraphSpacing ?? typography.paragraphSpacing) : paragraphSpacing
        paragraphStyle.lineSpacing = lineSpacing ?? typography.lineSpacing
        if typography.proseLineHeightMultiple > 1 && font == nil {
            // CSS line-height is a baseline line box, not extra native leading.
            // Leave the maximum open so emoji and formula attachments can grow.
            paragraphStyle.minimumLineHeight = effectiveFont.pointSize *
                (effectiveFont.pointSize > typography.bodySize ? 1.25 : typography.proseLineHeightMultiple)
            paragraphStyle.lineSpacing = 0
            if centersReadingLineBox {
                // AppKit puts a minimum line box's extra leading above the
                // glyphs. Split that leading evenly inside user-message cards.
                let naturalHeight = ceil(effectiveFont.ascender - effectiveFont.descender + effectiveFont.leading)
                let offset = max(0, paragraphStyle.minimumLineHeight - naturalHeight) / 2
                attributed.addAttribute(.baselineOffset, value: offset, range: fullRange)
            }
        }
        // Prose uses linguistic boundaries, including Chinese punctuation rules.
        // TextKit still breaks overlong tokens to fit; fenced code keeps literal
        // character wrapping rather than applying prose punctuation rules.
        paragraphStyle.lineBreakMode = font == nil ? .byWordWrapping : .byCharWrapping
        attributed.addAttribute(.paragraphStyle, value: paragraphStyle, range: fullRange)
        let inlineIntentKey = NSAttributedString.Key("NSInlinePresentationIntent")
        attributed.enumerateAttribute(inlineIntentKey, in: fullRange) { value, range, _ in
            guard let rawIntent = value as? NSNumber else { return }
            let intent = rawIntent.intValue
            let isCode = intent & 4 != 0
            let isStrong = intent & 2 != 0
            let isEmphasized = intent & 1 != 0
            let isStrikethrough = intent & 64 != 0
            // The entire line already has effectiveFont. Keep it for plain
            // runs and when a native font override is unavailable. Passing
            // a nil value to addAttribute raises an Objective-C exception.
            var replacement: MessageFont?
            if isCode {
                replacement = .monospacedSystemFont(ofSize: effectiveFont.pointSize, weight: isStrong ? .bold : .regular)
            } else {
                if isStrong {
                    replacement = .systemFont(ofSize: effectiveFont.pointSize,
                        weight: isEmphasized && typography.isChat ? .semibold : .bold)
                }
                if isEmphasized { replacement = italic(replacement ?? effectiveFont) }
            }
            if let replacement {
                attributed.addAttribute(.font, value: replacement, range: range)
            }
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

    #if canImport(AppKit)
    private static let secondaryText = MessageColor.labelColor
    private static let codeBackground = MessageColor.quaternaryLabelColor
    private static let quoteColor = MessageColor.secondaryLabelColor
    private static let separatorColor = MessageColor.separatorColor
    private static func italic(_ font: MessageFont) -> MessageFont {
        let descriptor = font.fontDescriptor.withSymbolicTraits(font.fontDescriptor.symbolicTraits.union(.italic))
        return MessageFont(descriptor: descriptor, size: font.pointSize) ?? font
    }
    #else
    private static let secondaryText = MessageColor.label
    private static let codeBackground = MessageColor.quaternaryLabel
    private static let quoteColor = MessageColor.secondaryLabel
    private static let separatorColor = MessageColor.separator
    private static func italic(_ font: MessageFont) -> MessageFont {
        guard let descriptor = font.fontDescriptor.withSymbolicTraits(
            font.fontDescriptor.symbolicTraits.union(.traitItalic)) else { return font }
        return MessageFont(descriptor: descriptor, size: font.pointSize)
    }
    #endif
}
