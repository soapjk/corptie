#if canImport(AppKit)
import AppKit
import Testing
@testable import CorptieConversation

@Suite("Reading typography") @MainActor
struct ConversationTypographyTests {
    @Test func chatUsesSystemBodyTextAndSmallerQuoteAndCodeBlocks() throws {
        let source = "正文 Body **重点** `inline`\n> 引用\n```\nlet value = 1\n```"
        for style in [MessageMarkdown.Style.user, .agent] {
            let result = MessageMarkdown.make(text: source, style: style, typography: .chat(bodySize: 17))
            func font(_ token: String) throws -> NSFont {
                let range = (result.string as NSString).range(of: token)
                try #require(range.location != NSNotFound)
                return try #require(result.attribute(.font, at: range.location, effectiveRange: nil) as? NSFont)
            }
            let body = try font("正文")
            let emphasis = try font("重点")
            let inline = try font("inline")
            let quote = try font("引用")
            let code = try font("let value")
            #expect(body == NSFont.systemFont(ofSize: 17, weight: .regular))
            #expect(emphasis == NSFont.systemFont(ofSize: 17, weight: .bold))
            #expect(inline == NSFont.monospacedSystemFont(ofSize: 17, weight: .regular))
            #expect(quote == NSFont.systemFont(ofSize: 14))
            #expect(code == NSFont.monospacedSystemFont(ofSize: 14, weight: .regular))
            let paragraph = try #require(result.attribute(.paragraphStyle, at: 0, effectiveRange: nil) as? NSParagraphStyle)
            #expect(paragraph.minimumLineHeight == 0 && paragraph.lineSpacing == 0)
        }
    }

    @Test func modelStrongEmphasisHandlesCJKPunctuationBesideText() throws {
        for typography in [ConversationTypography.classic, .codexReading] {
            for body in ["“带引号的文字”", "带括号（说明）", "文字。", "（含括号）", "English (note)", "“中文 `code`”"] {
                let rendered = MessageMarkdown.make(text: "前文**\(body)**后文", style: .agent, typography: typography)
                #expect(!rendered.string.contains("**"))
                #expect(!rendered.string.contains("CORPTIESTRONGBOUNDARY"))
                let target = body.contains("English") ? "English" : (body.contains("中文") ? "中文" : (body.contains("文字") ? "文字" : "括号"))
                let range = (rendered.string as NSString).range(of: target)
                let font = try #require(rendered.attribute(.font, at: range.location, effectiveRange: nil) as? NSFont)
                #expect(NSFontManager.shared.traits(of: font).contains(.boldFontMask))
                let trailing = try #require(rendered.attribute(.font, at: rendered.length - 1, effectiveRange: nil) as? NSFont)
                #expect(!NSFontManager.shared.traits(of: trailing).contains(.boldFontMask))
            }
            let literal = "CORPTIESTRONGBOUNDARY 前文**“引号”**后文"
            let rendered = MessageMarkdown.make(text: literal, style: .agent, typography: typography)
            #expect(rendered.string == "CORPTIESTRONGBOUNDARY 前文“引号”后文")
            let partial = MessageMarkdown.make(text: "前文**“引号”", style: .agent, typography: typography)
            #expect(partial.string == "前文**“引号”")
        }
    }

    @Test func strongRepairPreservesLinksCodeAndEscapedMarkers() throws {
        let source = #"前文**“[链接](https://example.com/a**b**c)”**后文 `**“代码”**` \*\*“原样”\*\*"#
        let rendered = MessageMarkdown.make(text: source, style: .agent)
        #expect(rendered.string == "前文“链接”后文 **“代码”** **“原样”**")
        let linkRange = (rendered.string as NSString).range(of: "链接")
        #expect((rendered.attribute(.link, at: linkRange.location, effectiveRange: nil) as? URL)?.absoluteString == "https://example.com/a**b**c")
        let table = try #require(ConversationMarkdownTables.parse("| A |\n|---|\n| 前文**“加粗”**后文 |").compactMap {
            if case .table(let table) = $0.content { return table }; return nil
        }.first)
        let layout = ConversationMarkdownTableLayout.measured(table, width: 320)
        #expect(layout.cells[1][0].string == "前文“加粗”后文")
    }

    @Test func modelStrongEmphasisToleratesInnerWhitespaceInBothSkins() throws {
        for typography in [ConversationTypography.classic, .codexReading] {
            for body in ["文字", "English words", "文字 `code`"] {
                let rendered = MessageMarkdown.make(text: "前文 ** \(body) ** 后文", style: .agent, typography: typography)
                #expect(!rendered.string.contains("**"))
                let range = (rendered.string as NSString).range(of: body.hasPrefix("文字") ? "文字" : "English")
                let font = try #require(rendered.attribute(.font, at: range.location, effectiveRange: nil) as? NSFont)
                #expect(NSFontManager.shared.traits(of: font).contains(.boldFontMask))
            }
            let partial = MessageMarkdown.make(text: "** 文字", style: .agent, typography: typography)
            #expect(partial.string.contains("**"))
            let code = MessageMarkdown.make(text: "`** 文字 **`", style: .agent, typography: typography)
            #expect(code.string == "** 文字 **")
            let escaped = MessageMarkdown.make(text: #"\*\* 文字 \*\*"#, style: .agent, typography: typography)
            #expect(escaped.string == "** 文字 **")
            let fenced = MessageMarkdown.make(text: "```\n** 文字 **\n```", style: .agent, typography: typography)
            #expect(fenced.string == "** 文字 **")
        }
    }

    @Test func classicRemainsDefaultAndFunctionalSurfacesStayCompact() {
        let text = "Hello **world**\n\nNext paragraph"
        let original = MessageMarkdown.make(text: text, style: .agent)
        #expect(original.isEqual(to: MessageMarkdown.make(text: text, style: .agent, typography: .classic)))
        #expect((original.attribute(.font, at: 0, effectiveRange: nil) as? NSFont)?.pointSize == 11)
        for role in [ConversationSurfaceRole.inspector, .process, .plan, .interaction, .project, .composer] {
            #expect(ConversationSkin.codexFlat.typography(for: role) == .classic)
        }
    }
    @Test func readingBodyHeadingsCodeAndUserHaveDistinctMetrics() {
        for (style, size) in [(MessageMarkdown.Style.agent, CGFloat(14)), (.user, 14)] {
            let value = MessageMarkdown.make(text: "正文 English 😀\n\nNext", style: style, typography: .codexReading)
            #expect((value.attribute(.font, at: 0, effectiveRange: nil) as? NSFont)?.pointSize == size)
            #expect((value.attribute(.paragraphStyle, at: 0, effectiveRange: nil) as? NSParagraphStyle)?.lineSpacing == 0)
        }
        let heading = MessageMarkdown.make(text: "# Heading", style: .agent, typography: .codexReading)
        #expect((heading.attribute(.font, at: 0, effectiveRange: nil) as? NSFont)?.pointSize == 22)
        let code = MessageMarkdown.make(text: "```swift\nlet a = 1\n```", style: .agent, typography: .codexReading)
        #expect((code.attribute(.font, at: 0, effectiveRange: nil) as? NSFont)?.pointSize == 13)
        let process = MessageMarkdown.make(text: "Tool", style: .process, typography: .codexReading)
        #expect((process.attribute(.font, at: 0, effectiveRange: nil) as? NSFont)?.pointSize == 10.5)
    }
    @Test func proseParagraphsUseTheWrappedLineBaselineDistance() throws {
        let source = String(repeating: "文", count: 16) + "\n\n文"
        for typography in [ConversationTypography.classic, .codexReading, .commentary(bodySize: 14)] {
            let value = MessageMarkdown.make(text: source, style: .agent, typography: typography)
            #expect(value.string == source)
            if typography.isCommentary {
                let paragraph = try #require(value.attribute(.paragraphStyle, at: 0, effectiveRange: nil) as? NSParagraphStyle)
                #expect(paragraph.minimumLineHeight == 20)
            }
            let storage = NSTextStorage(attributedString: value)
            let manager = NSLayoutManager()
            let container = NSTextContainer(size: CGSize(width: 86, height: 500))
            storage.addLayoutManager(manager)
            manager.addTextContainer(container)
            manager.ensureLayout(for: container)
            var baselines: [CGFloat] = []
            manager.enumerateLineFragments(forGlyphRange: manager.glyphRange(for: container)) { rect, _, _, range, _ in
                let start = manager.characterIndexForGlyph(at: range.location)
                if (value.string as NSString).character(at: start) != 10 {
                    baselines.append(rect.minY + manager.location(forGlyphAt: range.location).y)
                }
            }
            #expect(baselines.count >= 3)
            let gaps = zip(baselines.dropFirst(), baselines).map { $0 - $1 }
            #expect(abs(try #require(gaps.last) - #require(gaps.first)) < 0.1)
        }
    }
    @Test func tableCacheReplacesProfileWithoutReusingOldFonts() throws {
        let table = try #require(ConversationMarkdownTables.parse("| A | B |\n|---|---|\n| word | value |").compactMap {
            if case .table(let table) = $0.content { return table }; return nil
        }.first)
        let classic = ConversationMarkdownTableLayout.measured(table, width: 320)
        let reading = ConversationMarkdownTableLayout.measured(table, width: 320, typography: .codexReading)
        #expect((reading.cells[1][0].attribute(.font, at: 0, effectiveRange: nil) as? NSFont)?.pointSize == 14)
        #expect(reading !== classic)
        #expect(ConversationMarkdownTableLayout.measured(table, width: 320, typography: .codexReading) === reading)
        let restored = ConversationMarkdownTableLayout.measured(table, width: 320)
        #expect(restored.cells[1][0].isEqual(to: classic.cells[1][0]))
        #expect(restored.height == classic.height)
    }
    @Test func formulaImagesMatchTypographyAfterRoundTrip() throws {
        func attachment(_ typography: ConversationTypography) throws -> NSTextAttachment {
            let text = MessageMarkdown.make(text: "$$x^2 + y^2$$", style: .agent, typography: typography)
            return try #require(text.attribute(.attachment, at: 0, effectiveRange: nil) as? NSTextAttachment)
        }
        let small = try attachment(.classic)
        let large = try attachment(.codexReading)
        #expect(large.bounds.height > small.bounds.height)
        #expect(try attachment(.classic).bounds == small.bounds)
    }
}

#endif

#if os(macOS)
extension ConversationTypographyTests {
    @Test func readingProseMatchesUserAndComposerWeight() throws {
        func font(_ style: MessageMarkdown.Style) throws -> NSFont {
            let value = MessageMarkdown.make(text: "普通正文 Plain text", style: style, typography: .codexReading)
            return try #require(value.attribute(.font, at: 0, effectiveRange: nil) as? NSFont)
        }
        let reply = try font(.agent)
        #expect(reply == (try font(.user)))
        #expect(reply == WorkbenchTypography.nativeFont(for: .composerInput))
    }
}
#endif

#if os(macOS)
extension ConversationTypographyTests {
    @Test func userLineBoxSplitsExtraLeadingWithoutChangingLineHeight() throws {
        for source in ["好", "先用2吧", "Hello", "中文 English"] {
            let text = MessageMarkdown.make(text: source, style: .user, typography: .codexReading)
            let natural = NSMutableAttributedString(attributedString: text)
            natural.removeAttribute(.baselineOffset, range: NSRange(location: 0, length: natural.length))
            let paragraph = try #require(text.attribute(.paragraphStyle, at: 0, effectiveRange: nil) as? NSParagraphStyle)
            let naturalParagraph = paragraph.mutableCopy() as! NSMutableParagraphStyle
            naturalParagraph.minimumLineHeight = 0
            natural.addAttribute(.paragraphStyle, value: naturalParagraph, range: NSRange(location: 0, length: natural.length))
            func geometry(_ value: NSAttributedString) -> (height: CGFloat, baseline: CGFloat) {
                let storage = NSTextStorage(attributedString: value)
                let manager = NSLayoutManager()
                let container = NSTextContainer(size: NSSize(width: 300, height: 1000))
                container.lineFragmentPadding = 0
                manager.addTextContainer(container)
                storage.addLayoutManager(manager)
                manager.ensureLayout(for: container)
                return (manager.usedRect(for: container).height, manager.location(forGlyphAt: 0).y)
            }
            let full = geometry(text), normal = geometry(natural)
            let halfLeading = (full.height - normal.height) / 2
            #expect(full.height == 22.75)
            #expect(abs(full.baseline - normal.baseline - halfLeading) < 0.5)
            let classic = MessageMarkdown.make(text: source, style: .user)
            #expect(classic.attribute(.baselineOffset, at: 0, effectiveRange: nil) == nil)
            let reply = MessageMarkdown.make(text: source, style: .agent, typography: .codexReading)
            #expect(reply.attribute(.baselineOffset, at: 0, effectiveRange: nil) == nil)
        }
    }

    @Test func readingLineBoxesAndHangingListsMatchWebLayout() throws {
        for role in [MessageMarkdown.Style.agent, .user] {
            let text = MessageMarkdown.make(text: "中文 English long paragraph", style: role, typography: .codexReading)
            let paragraph = try #require(text.attribute(.paragraphStyle, at: 0, effectiveRange: nil) as? NSParagraphStyle)
            #expect(paragraph.minimumLineHeight == 22.75)
            #expect(paragraph.maximumLineHeight == 0)
            #expect(paragraph.lineSpacing == 0)
        }
        for source in ["- Long list item", "12. Long list item"] {
            let text = MessageMarkdown.make(text: source + "\nNext paragraph", style: .agent, typography: .codexReading)
            let paragraph = try #require(text.attribute(.paragraphStyle, at: 0, effectiveRange: nil) as? NSParagraphStyle)
            #expect(paragraph.headIndent > paragraph.firstLineHeadIndent)
            #expect(paragraph.paragraphSpacing == 4)
        }
    }
}
#endif
