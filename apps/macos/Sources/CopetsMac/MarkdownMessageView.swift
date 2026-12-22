import AppKit
import SwiftUI
import CorptieClientCore
import CorptieConversation
@preconcurrency import MarkdownUI

struct MarkdownMessageView: View {
    let text: String
    var baseDirectory: String? = nil
    var fontSize: CGFloat = 11
    var fontWeight: Font.Weight = .medium
    var foregroundColor: Color = CorptiePalette.secondaryText
    var allowsSelection = true
    /// When `false`, the owning bubble provides a measured width. Markdown then
    /// wraps inside that proposal instead of owning the card's width policy.
    var fillWidth = true
    /// 当 `fillWidth == false` 时气泡收缩到的最大宽度（对应 Rudder `max-w-[72ch]`）。
    var maxContentWidth: CGFloat? = nil
    var typography: ConversationTypography = .classic

    @ViewBuilder
    var body: some View {
        if allowsSelection {
            markdownContent
                .textSelection(.enabled)
        } else {
            markdownContent
        }
    }

    private var markdownContent: some View {
        let preparedContent = MarkdownRenderCache.shared.content(
            text: text,
            baseDirectory: baseDirectory
        )
        let content = Markdown(preparedContent)
            .markdownTheme(.corptieMessage(typography: typography))
            .font(.system(size: typography.isReading ? typography.bodySize : fontSize, weight: typography.isReading ? .regular : fontWeight))
            .foregroundStyle(foregroundColor)
            .fixedSize(horizontal: false, vertical: true)
            .environment(\.openURL, OpenURLAction { url in
                MessageLinkOpener.open(url, baseDirectory: baseDirectory)
            })
        return Group {
            if fillWidth {
                content.frame(maxWidth: .infinity, alignment: .leading)
            } else if let maxContentWidth {
                // maxContentWidth 只是富文本安全上限；真正的气泡宽度由外层共享策略决定。
                content.frame(maxWidth: maxContentWidth, alignment: .leading)
            } else {
                content.fixedSize()
            }
        }
    }
}

/// Caches both Corptie's link preparation and MarkdownUI's parsed block tree.
///
/// The active Timeline pipeline prepares this cache off the selection path;
/// normal rendering uses the same entry point so a cold archived miss remains
/// correct without hover-based preloading.
@MainActor
final class MarkdownRenderCache {
    private struct Key: Hashable {
        let text: String
        let baseDirectory: String?
    }

    private struct Entry {
        let content: MarkdownContent
        let characterCost: Int
    }

    static let shared = MarkdownRenderCache()

    private var entries: [Key: Entry] = [:]
    private var recency: [Key] = []
    private var totalCharacterCost = 0
    private let entryLimit = 512
    private let characterLimit = 2_000_000

    func content(text: String, baseDirectory: String?) -> MarkdownContent {
        let key = Key(text: text, baseDirectory: normalized(baseDirectory))
        if let entry = entries[key] {
            touch(key)
            return entry.content
        }

        let content = ChatPerformanceTrace.measure("markdown.preprocess") {
            ChatPerformanceRecorder.shared.increment(.markdownPreprocesses)
            ChatPerformanceRecorder.shared.increment(.markdownCharacters, by: Int64(text.count))
            let preparedMarkdown = ClickableMessageText.markdown(
                from: text,
                baseDirectory: key.baseDirectory
            )
            return MarkdownContent(preparedMarkdown)
        }
        // The source and parsed tree are both retained. A conservative source
        // multiplier bounds the cache without walking the parsed tree again.
        let characterCost = max(1, text.count * 2)
        entries[key] = Entry(content: content, characterCost: characterCost)
        recency.append(key)
        totalCharacterCost += characterCost
        evictIfNeeded()
        return content
    }

    func contains(text: String, baseDirectory: String?) -> Bool {
        entries[Key(text: text, baseDirectory: normalized(baseDirectory))] != nil
    }

    func removeAllForTesting() {
        entries.removeAll(keepingCapacity: false)
        recency.removeAll(keepingCapacity: false)
        totalCharacterCost = 0
    }

    private func normalized(_ baseDirectory: String?) -> String? {
        guard let value = baseDirectory?.trimmingCharacters(in: .whitespacesAndNewlines),
              !value.isEmpty else { return nil }
        return value
    }

    private func touch(_ key: Key) {
        recency.removeAll { $0 == key }
        recency.append(key)
    }

    private func evictIfNeeded() {
        while recency.count > entryLimit || totalCharacterCost > characterLimit,
              let oldest = recency.first {
            recency.removeFirst()
            guard let removed = entries.removeValue(forKey: oldest) else { continue }
            totalCharacterCost = max(0, totalCharacterCost - removed.characterCost)
        }
    }
}

struct MessageLinkTarget: Equatable {
    enum Kind: Equatable {
        case web
        case file
        case directory
        case revealOnly
        case artifact(ClientResourceFocus)
    }

    let kind: Kind
    let url: URL
}

enum MessageLinkResolutionError: Error, Equatable {
    case emptyTarget
    case unsupportedScheme(String)
    case invalidArtifactLink
    case remoteFileHost(String)
    case missingBaseDirectory(String)
    case missingFile(String)

    @MainActor
    var localizedMessage: String {
        switch self {
        case .emptyTarget:
            return L10n("The link target is empty.")
        case .unsupportedScheme(let scheme):
            return L10nFormat("This link type is not supported: %@", scheme)
        case .invalidArtifactLink:
            return "Artifact 链接无效"
        case .remoteFileHost(let host):
            return L10nFormat("Remote file links are not supported: %@", host)
        case .missingBaseDirectory(let path):
            return L10nFormat("The relative file link has no workspace: %@", path)
        case .missingFile(let path):
            return L10nFormat("The linked file does not exist: %@", path)
        }
    }
}

/// Resolves message links without opening them. File-system work is intentionally
/// confined to the click path; message parsing, row layout, and scrolling never
/// call this resolver.
enum MessageLinkResolver {
    private static let allowedWebSchemes: Set<String> = ["http", "https", "mailto"]
    private static let revealOnlyExtensions: Set<String> = ["app", "command", "dmg", "pkg"]

    /// Artifact identities are opaque colon-separated identifiers, not file
    /// paths or server URLs. Decode once and retain the complete identity,
    /// including the historical worker-work namespace. Authorization belongs
    /// to the existing resource API, never to this syntax check.
    static func resolveArtifactID(_ url: URL) -> Result<String, MessageLinkResolutionError> {
        resolveArtifactFocus(url).map(\.id)
    }

    static func resolveArtifactFocus(_ url: URL) -> Result<ClientResourceFocus, MessageLinkResolutionError> {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              components.scheme?.lowercased() == "artifact",
              components.host == nil, components.fragment == nil,
              let identifier = components.percentEncodedPath.removingPercentEncoding,
              !identifier.isEmpty,
              identifier.split(separator: ":", omittingEmptySubsequences: false).allSatisfy({ !$0.isEmpty }),
              identifier.utf8.allSatisfy({ byte in
                  (65...90).contains(byte) || (97...122).contains(byte)
                      || (48...57).contains(byte) || byte == 45 || byte == 95 || byte == 58
              }) else { return .failure(.invalidArtifactLink) }
        let id = "artifact:" + identifier
        guard components.query != nil else { return .success(.init(id: id)) }
        let parameters = (components.queryItems ?? []).filter { $0.name != "hash" }
        guard parameters.count == 1, parameters[0].name == "version",
              let rawVersion = parameters[0].value,
              rawVersion.utf8.allSatisfy({ (48...57).contains($0) }),
              let version = Int(rawVersion), version > 0 else { return .failure(.invalidArtifactLink) }
        return .success(.init(id: id, version: version))
    }

    static func resolve(
        _ url: URL,
        baseDirectory: String?,
        fileManager: FileManager = .default
    ) -> Result<MessageLinkTarget, MessageLinkResolutionError> {
        let scheme = url.scheme?.lowercased()
        if scheme == "artifact" {
            return resolveArtifactFocus(url).map { MessageLinkTarget(kind: .artifact($0), url: url) }
        }
        if let scheme, !scheme.isEmpty, scheme != "file" {
            guard allowedWebSchemes.contains(scheme) else {
                return .failure(.unsupportedScheme(scheme))
            }
            return .success(MessageLinkTarget(
                kind: .web,
                url: url
            ))
        }

        if scheme == "file",
           let host = url.host,
           !host.isEmpty,
           host.lowercased() != "localhost" {
            return .failure(.remoteFileHost(host))
        }

        var path = url.path.removingPercentEncoding ?? url.path
        if path.isEmpty {
            path = url.relativeString.removingPercentEncoding ?? url.relativeString
        }
        guard !path.isEmpty else { return .failure(.emptyTarget) }

        let expanded = (path as NSString).expandingTildeInPath
        let candidate: URL
        if expanded.hasPrefix("/") {
            candidate = URL(fileURLWithPath: expanded)
        } else {
            guard let normalizedBaseDirectory = normalized(baseDirectory) else {
                return .failure(.missingBaseDirectory(path))
            }
            candidate = URL(fileURLWithPath: normalizedBaseDirectory, isDirectory: true)
                .appendingPathComponent(expanded)
        }

        guard let existingURL = existingFileURL(candidate, fileManager: fileManager) else {
            return .failure(.missingFile(candidate.standardizedFileURL.path))
        }
        let resolvedURL = existingURL.resolvingSymlinksInPath().standardizedFileURL
        var isDirectory: ObjCBool = false
        guard fileManager.fileExists(atPath: resolvedURL.path, isDirectory: &isDirectory) else {
            return .failure(.missingFile(resolvedURL.path))
        }

        let kind: MessageLinkTarget.Kind
        if isDirectory.boolValue {
            kind = .directory
        } else if revealOnlyExtensions.contains(resolvedURL.pathExtension.lowercased())
                    || fileManager.isExecutableFile(atPath: resolvedURL.path) {
            kind = .revealOnly
        } else {
            kind = .file
        }
        return .success(MessageLinkTarget(
            kind: kind,
            url: resolvedURL
        ))
    }

    private static func normalized(_ baseDirectory: String?) -> String? {
        guard let value = baseDirectory?.trimmingCharacters(in: .whitespacesAndNewlines),
              !value.isEmpty else { return nil }
        return value
    }

    private static func existingFileURL(_ url: URL, fileManager: FileManager) -> URL? {
        let standardized = url.standardizedFileURL
        if fileManager.fileExists(atPath: standardized.path) { return standardized }
        let withoutLocation = standardized.path.replacingOccurrences(
            of: #":\d+(?::\d+)?$"#,
            with: "",
            options: .regularExpression
        )
        guard withoutLocation != standardized.path,
              fileManager.fileExists(atPath: withoutLocation) else { return nil }
        return URL(fileURLWithPath: withoutLocation).standardizedFileURL
    }

}

struct MessageMarkdownImageReference: Equatable {
    let source: String
    let url: URL
}

/// Pure path parsing used while building message rows. This deliberately does
/// not touch the file system: existence and file-kind checks belong to the
/// explicit click path in `MessageLinkResolver`.
enum MessageLinkSyntax {
    static func localFileURL(for path: String, baseDirectory: String?) -> URL? {
        let withoutLocation = path.replacingOccurrences(
            of: #":\d+(?::\d+)?$"#,
            with: "",
            options: .regularExpression
        )
        let decoded = withoutLocation.removingPercentEncoding ?? withoutLocation
        let expanded = (decoded as NSString).expandingTildeInPath
        if expanded.hasPrefix("/") {
            return URL(fileURLWithPath: expanded).standardizedFileURL
        }
        guard let baseDirectory = normalizedBaseDirectory(baseDirectory) else { return nil }
        return URL(fileURLWithPath: baseDirectory, isDirectory: true)
            .appendingPathComponent(expanded)
            .standardizedFileURL
    }

    static func isContained(_ url: URL, in baseDirectory: String?) -> Bool {
        guard let baseDirectory = normalizedBaseDirectory(baseDirectory) else { return false }
        let root = URL(fileURLWithPath: baseDirectory, isDirectory: true).standardizedFileURL.pathComponents
        let candidate = url.standardizedFileURL.pathComponents
        return candidate.count >= root.count && Array(candidate.prefix(root.count)) == root
    }

    private static func normalizedBaseDirectory(_ value: String?) -> String? {
        guard let value = value?.trimmingCharacters(in: .whitespacesAndNewlines),
              !value.isEmpty else { return nil }
        return value
    }
}

/// Extracts explicit Markdown images so the native AppKit message row can feed
/// them into the same cached thumbnail pipeline as managed chat attachments.
/// Parsing is intentionally bounded and skips fenced code examples.
enum MessageMarkdownImageResolver {
    private static let image = try! NSRegularExpression(
        pattern: #"!\[[^\]]*\]\(\s*(?:<([^>]+)>|([^\s\)]+))(?:\s+(?:\"[^\"]*\"|'[^']*'))?\s*\)"#
    )

    static func references(
        in markdown: String,
        baseDirectory: String?,
        fileManager _: FileManager = .default,
        parsed: [ConversationMessageImageReference]? = nil
    ) -> [MessageMarkdownImageReference] {
        var seen = Set<URL>()
        var references: [MessageMarkdownImageReference] = []
        for reference in parsed ?? ConversationMessageImageReference.parse(markdown) {
                let destination = reference.source
                let targetURL: URL?
                if let remoteURL = URL(string: destination),
                   ["http", "https", "artifact", "corptie-image"].contains(remoteURL.scheme?.lowercased() ?? "") {
                    targetURL = remoteURL
                } else {
                    let rawPath: String
                    if let fileURL = URL(string: destination), fileURL.isFileURL {
                        rawPath = fileURL.path
                    } else {
                        rawPath = destination
                    }
                    let localURL = MessageLinkSyntax.localFileURL(
                        for: rawPath,
                        baseDirectory: baseDirectory
                    )
                    // Automatic image rendering is limited to the authorized
                    // Workspace. External files are only accessed after a user click.
                    targetURL = localURL.flatMap {
                        MessageLinkSyntax.isContained($0, in: baseDirectory) ? $0 : nil
                    }
                }
                guard let targetURL, seen.insert(targetURL).inserted else { continue }
                references.append(MessageMarkdownImageReference(
                    source: destination,
                    url: targetURL
                ))
                if references.count == 8 { return references }
        }
        return references
    }
}

enum MessageLinkOpener {
    @MainActor
    static func open(_ url: URL, baseDirectory: String?) -> OpenURLAction.Result {
        handle(url, baseDirectory: baseDirectory) ? .handled : .discarded
    }

    /// Returns `true` whenever Corptie consumed the click, including a rejected
    /// target for which an error was shown. Returning true prevents NSTextView
    /// from retrying the unsafe/raw destination through its default handler.
    @MainActor
    static func handle(_ url: URL, baseDirectory: String?) -> Bool {
        switch MessageLinkResolver.resolve(url, baseDirectory: baseDirectory) {
        case .failure(let error):
            presentError(error.localizedMessage)
            return true
        case .success(let target):
            let didOpen: Bool
            switch target.kind {
            case .artifact(let focus):
                AppTabRouter.shared.openResource(focus)
                didOpen = true
            case .web, .file, .directory:
                didOpen = NSWorkspace.shared.open(target.url)
            case .revealOnly:
                NSWorkspace.shared.activateFileViewerSelecting([target.url])
                didOpen = true
            }
            if !didOpen {
                presentError(L10nFormat("The link could not be opened: %@", target.url.absoluteString))
            }
            return true
        }
    }

    /// Kept as a narrow compatibility helper for callers and tests that only
    /// need local-file normalization.
    static func fileURL(from url: URL, baseDirectory: String?) -> URL? {
        guard case .success(let target) = MessageLinkResolver.resolve(
            url,
            baseDirectory: baseDirectory
        ) else { return nil }
        switch target.kind {
        case .file, .directory, .revealOnly: return target.url
        case .web, .artifact: return nil
        }
    }

    @MainActor
    private static func presentError(_ message: String) {
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = L10n("Unable to open link")
        alert.informativeText = message
        alert.addButton(withTitle: L10n("OK"))
        alert.runModal()
    }
}

enum ClickableMessageText {
    private static let candidateRegex = try! NSRegularExpression(
        pattern: #"https?://[^\s<>\[\]]+|file://[^\s<>\[\]]+|(?<![\w])(?:~?/|\.\.?/)[^\s<>\[\]`]+|(?<![\w])(?:[\w.-]+/)+[\w.-]+\.[A-Za-z0-9]{1,12}"#,
        options: [.caseInsensitive]
    )
    private static let protectedRegex = try! NSRegularExpression(
        pattern: #"`[^`]*`|!?\[[^\]]*\]\([^\)]*\)|<(?:(?:https?|file)://)[^>]+>"#,
        options: [.caseInsensitive]
    )
    // Before the closing parenthesis, Markdown would lay out the whole URL
    // as prose, then remove those lines as soon as the link becomes valid.
    private static let unfinishedLink = try! NSRegularExpression(
        pattern: #"(?<![!\\])\[([^\[\]`]+)\]\([ \t]*<?(?:(?:https?|file)://|artifact:|~?/|\.\.?/)[^\s()`]*\z"#,
        options: [.caseInsensitive]
    )

    @MainActor
    static func markdown(from text: String, baseDirectory: String?, streaming: Bool = false) -> String {
        ClickableMessageTextCache.shared.markdown(from: text, baseDirectory: baseDirectory, streaming: streaming)
    }

    static func rewriteLinks(in text: String, baseDirectory: String?, streaming: Bool = false) -> String {
        var fence: Character?
        let lines = text.components(separatedBy: "\n")
        return lines.enumerated().map { index, line in
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                if fence == trimmed.first { fence = nil } else if fence == nil { fence = trimmed.first }
                return line
            }
            guard fence == nil else { return line }
            if streaming, index == lines.count - 1, line.contains("]("),
               let match = unfinishedLink.firstMatch(in: line, range: NSRange(line.startIndex..., in: line)),
               let link = Range(match.range, in: line), let label = Range(match.range(at: 1), in: line),
               line[..<link.lowerBound].filter({ $0 == "`" }).count.isMultiple(of: 2) {
                return linkCandidates(in: String(line[..<link.lowerBound]), baseDirectory: baseDirectory) + String(line[label])
            }
            return linkCandidates(in: line, baseDirectory: baseDirectory)
        }.joined(separator: "\n")
    }

    private static func linkCandidates(in line: String, baseDirectory: String?) -> String {
        let fullRange = NSRange(line.startIndex..<line.endIndex, in: line)
        let protectedRanges = protectedRegex.matches(in: line, range: fullRange).map(\.range)
        let matches = candidateRegex.matches(in: line, range: fullRange).reversed()
        var result = line

        for match in matches where !protectedRanges.contains(where: { NSIntersectionRange($0, match.range).length > 0 }) {
            guard let range = Range(match.range, in: result) else { continue }
            let rawCandidate = String(result[range])
            let candidate = trimmingTrailingPunctuation(from: rawCandidate)
            guard !candidate.isEmpty else { continue }

            let destination: URL?
            if candidate.lowercased().hasPrefix("http://") || candidate.lowercased().hasPrefix("https://") {
                destination = URL(string: candidate)
            } else if candidate.lowercased().hasPrefix("file://") {
                destination = URL(string: candidate)
            } else {
                destination = MessageLinkSyntax.localFileURL(for: candidate, baseDirectory: baseDirectory)
            }
            guard let destination else { continue }

            let suffix = rawCandidate.dropFirst(candidate.count)
            let label = candidate
                .replacingOccurrences(of: "\\", with: "\\\\")
                .replacingOccurrences(of: "[", with: "\\[")
                .replacingOccurrences(of: "]", with: "\\]")
            result.replaceSubrange(range, with: "[\(label)](<\(destination.absoluteString)>)\(suffix)")
        }
        return result
    }

    private static func trimmingTrailingPunctuation(from value: String) -> String {
        var result = value
        while let last = result.last, ".,;:!?，。；：！？".contains(last) {
            result.removeLast()
        }
        while result.last == ")", result.filter({ $0 == ")" }).count > result.filter({ $0 == "(" }).count {
            result.removeLast()
        }
        return result
    }
}

/// 缓存链接重写结果。此前 `ClickableMessageText.markdown` 在每次消息行重建时都会
/// 重跑两个正则；文件路径解析本身保持纯字符串操作，真正的磁盘检查只发生在点击后。
/// 这里补上输入侧缓存，与 MarkdownUI 的 `MarkdownRenderCache` 对称。
@MainActor
final class ClickableMessageTextCache {
    private struct Key: Hashable {
        let text: String
        let baseDirectory: String?
        let streaming: Bool
    }

    static let shared = ClickableMessageTextCache()

    private var values: [Key: String] = [:]
    private var recency: [Key] = []
    private var totalCharacterCost = 0
    private let entryLimit = 1_000
    private let characterLimit = 2_000_000

    func markdown(from text: String, baseDirectory: String?, streaming: Bool = false) -> String {
        let key = Key(text: text, baseDirectory: normalized(baseDirectory), streaming: streaming)
        if let cached = values[key] {
            touch(key)
            return cached
        }
        let result = ClickableMessageText.rewriteLinks(in: text, baseDirectory: key.baseDirectory, streaming: streaming)
        values[key] = result
        recency.append(key)
        totalCharacterCost += max(1, text.count)
        evictIfNeeded()
        return result
    }

    func contains(text: String, baseDirectory: String?) -> Bool {
        values[Key(text: text, baseDirectory: normalized(baseDirectory), streaming: false)] != nil
    }

    func removeAllForTesting() {
        values.removeAll(keepingCapacity: false)
        recency.removeAll(keepingCapacity: false)
        totalCharacterCost = 0
    }

    private func normalized(_ baseDirectory: String?) -> String? {
        guard let value = baseDirectory?.trimmingCharacters(in: .whitespacesAndNewlines),
              !value.isEmpty else { return nil }
        return value
    }

    private func touch(_ key: Key) {
        recency.removeAll { $0 == key }
        recency.append(key)
    }

    private func evictIfNeeded() {
        while recency.count > entryLimit || totalCharacterCost > characterLimit,
              let oldest = recency.first {
            recency.removeFirst()
            guard values.removeValue(forKey: oldest) != nil else { continue }
            totalCharacterCost = max(0, totalCharacterCost - max(1, oldest.text.count))
        }
    }
}

private extension Theme {
    @MainActor
    static func corptieMessage(typography: ConversationTypography) -> Theme { Theme.gitHub
        .text {
            FontSize(typography.isReading ? typography.bodySize : 11)
        }
        .heading1 { configuration in
            compactHeading(configuration, size: typography.isReading ? typography.headingSize(level: 1) / typography.bodySize : 1.45, top: typography.isReading ? 14 : 8, bottom: typography.isReading ? 10 : 5)
        }
        .heading2 { configuration in
            compactHeading(configuration, size: typography.isReading ? typography.headingSize(level: 2) / typography.bodySize : 1.3, top: typography.isReading ? 14 : 7, bottom: typography.isReading ? 10 : 4)
        }
        .heading3 { configuration in
            compactHeading(configuration, size: typography.isReading ? typography.headingSize(level: 3) / typography.bodySize : 1.18, top: typography.isReading ? 14 : 6, bottom: typography.isReading ? 10 : 4)
        }
        .heading4 { configuration in
            compactHeading(configuration, size: typography.isReading ? typography.headingSize(level: 4) / typography.bodySize : 1.08, top: typography.isReading ? 14 : 5, bottom: typography.isReading ? 10 : 3)
        }
        .heading5 { configuration in
            compactHeading(configuration, size: typography.isReading ? typography.headingSize(level: 5) / typography.bodySize : 1, top: typography.isReading ? 14 : 5, bottom: typography.isReading ? 10 : 3)
        }
        .heading6 { configuration in
            compactHeading(configuration, size: typography.isReading ? typography.headingSize(level: 6) / typography.bodySize : 0.95, top: typography.isReading ? 14 : 5, bottom: typography.isReading ? 10 : 3)
        }
        .paragraph { configuration in
            configuration.label
                .fixedSize(horizontal: false, vertical: true)
                .relativeLineSpacing(.em(typography.isReading ? 0.25 : 0.18))
                .markdownMargin(top: 0, bottom: typography.isReading ? 10 : 7)
        }
        .codeBlock { configuration in
            ScrollView(.horizontal) {
                configuration.label
                    .fixedSize(horizontal: false, vertical: true)
                    .relativeLineSpacing(.em(typography.isReading ? 0.25 : 0.18))
                    .markdownTextStyle {
                        FontFamilyVariant(.monospaced)
                        FontSize(.em(typography.isReading ? typography.codeSize / typography.bodySize : 0.9))
                    }
                    .padding(9)
            }
            .background(Color.black.opacity(0.045))
            .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            .markdownMargin(top: 1, bottom: 7)
        }
        .listItem { configuration in
            configuration.label
                .markdownMargin(top: .em(0.12))
        }

    }

    @MainActor
    static func compactHeading(
        _ configuration: BlockConfiguration,
        size: Double,
        top: CGFloat,
        bottom: CGFloat
    ) -> some View {
        configuration.label
            .relativeLineSpacing(.em(0.1))
            .markdownMargin(top: top, bottom: bottom)
            .markdownTextStyle {
                FontWeight(.semibold)
                FontSize(.em(size))
            }
    }
}
