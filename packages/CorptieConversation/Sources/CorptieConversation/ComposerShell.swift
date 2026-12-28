import SwiftUI
import CorptieClientCore

/// Geometry of the message composer row, identical on macOS (`MessageComposer`)
/// and iPad. Hosts keep their own text engine (NSTextView / UITextView); the
/// clamp, chip strip, action glyphs and model menu frame live here.
public enum ComposerModelMenuPresentation: Equatable, Sendable {
    case compact, regular
}

public enum ComposerShellMetrics {
    public static let minimumInputHeight: CGFloat = 30
    public static let maximumInputHeight: CGFloat = 96
    public static let inputFontSize: CGFloat = 12
    public static let textInsetHeight: CGFloat = 6
    public static let cornerRadius: CGFloat = 13
    public static let actionGlyphEdge: CGFloat = 24
    public static let actionHitEdge: CGFloat = 28
    public static let toolbarInset: CGFloat = 8
    public static let actionVisualEdge: CGFloat = 22
    public static let attachmentStripHeight: CGFloat = 62
    public static let attachmentChipEdge: CGFloat = 48
    public static let attachmentChipCornerRadius: CGFloat = 8
    public static let attachmentSpacing: CGFloat = 7
    public static let maximumAttachments = 8
    public static let maximumMentions = 8
    public static let modelMenuHeight: CGFloat = 30
    public static let modelMenuCornerRadius: CGFloat = 12

    /// A single text line plus insets at rest; grow with content up to 96pt.
    public static func resolvedInputHeight(for contentHeight: CGFloat) -> CGFloat {
        min(maximumInputHeight, max(minimumInputHeight, ceil(contentHeight)))
    }

    /// Compact clients keep a 54–74pt menu; regular desktop menus reserve readable space.
    public static func modelMenuMaxWidth(composerWidth: CGFloat,
                                        presentation: ComposerModelMenuPresentation = .compact) -> CGFloat {
        switch presentation {
        case .compact:
            guard composerWidth.isFinite, composerWidth > 0 else { return 74 }
            return max(54, min(74, composerWidth / 6))
        case .regular:
            guard composerWidth.isFinite, composerWidth > 0 else { return 176 }
            return max(176, min(240, composerWidth * 0.35))
        }
    }
}

/// Hardware-key semantics of the editor (`ComposerSubmitTextView.keyDown`):
/// Return submits, Shift+Return inserts a newline, marked text always belongs
/// to the input method, and an open mention menu owns arrows / Return / Escape.
public enum ComposerKeyPolicy {
    public enum Key: Sendable { case `return`, upArrow, downArrow, escape }
    public enum Action: Equatable, Sendable {
        case passThrough, submit, mentionMove(Int), mentionSelect, mentionDismiss
    }

    /// `mentionMenuActive` is "a query exists and has candidates". A query
    /// without candidates does not capture Return: the host clears it and sends.
    public static func action(for key: Key, shift: Bool, hasMarkedText: Bool, mentionMenuActive: Bool) -> Action {
        switch key {
        case .downArrow: return mentionMenuActive ? .mentionMove(1) : .passThrough
        case .upArrow: return mentionMenuActive ? .mentionMove(-1) : .passThrough
        case .escape: return mentionMenuActive ? .mentionDismiss : .passThrough
        case .return:
            if hasMarkedText || shift { return .passThrough }
            return mentionMenuActive ? .mentionSelect : .submit
        }
    }
}

/// Model / reasoning labels of the composer's model menu.
public enum ComposerModelLabel {
    public static let maximumCharacterCount = 15

    public static func compact(_ value: String) -> String {
        guard value.count > maximumCharacterCount else { return value }
        return String(value.prefix(maximumCharacterCount - 1)) + "…"
    }

    public static func reasoningShort(_ value: String) -> String {
        switch value.lowercased() {
        case "low": "L"
        case "medium": "M"
        case "high": "H"
        case "xhigh": "XH"
        default: value.uppercased()
        }
    }

    public static func reasoningTitle(_ value: String) -> String {
        switch value.lowercased() {
        case "low": "Low"
        case "medium": "Medium"
        case "high": "High"
        case "xhigh": "Extra High"
        default: value
        }
    }

    public static func menuEnabled(canSwitchModel: Bool, canSwitchReasoning: Bool,
                                   isSwitchingModel: Bool, isSwitchingReasoning: Bool) -> Bool {
        (canSwitchModel || canSwitchReasoning) && !isSwitchingModel && !isSwitchingReasoning
    }
}

/// One row of the @-mention menu. `id` is the mention identity (`type:targetId`).
public struct ComposerMentionSuggestion: Identifiable, Equatable, Sendable {
    public enum Kind: String, Sendable { case project, session, skill, mcp }
    public let id: String
    public let kind: Kind
    public let targetId: String
    public let displayName: String
    public let detail: String

    public init(kind: Kind, targetId: String, displayName: String, detail: String) {
        self.kind = kind
        self.targetId = targetId
        self.displayName = displayName
        self.detail = detail
        id = kind.rawValue + ":" + targetId
    }

    public var symbol: String {
        switch kind {
        case .project: "briefcase"
        case .session: "bubble.left.and.bubble.right"
        case .skill: "shippingbox"
        case .mcp: "point.3.connected.trianglepath.dotted"
        }
    }
}

/// Candidate ordering and filtering of the desktop composer: every Project, each
/// followed by its sessions; sessions outside any Project last; already-mentioned
/// targets and the current session excluded; at most `maximumMentions` active.
public enum ComposerMentionCatalog {
    public struct Ability: Sendable, Equatable {
        public let id: String
        public let name: String
        public let kind: ComposerMentionSuggestion.Kind
        public init(id: String, name: String, kind: ComposerMentionSuggestion.Kind) {
            self.id = id; self.name = name; self.kind = kind
        }
    }
    public struct Project: Sendable { public let id: String; public let name: String
        public init(id: String, name: String) { self.id = id; self.name = name } }
    public struct Session: Sendable { public let id: String; public let title: String; public let projectId: String?
        public init(id: String, title: String, projectId: String?) { self.id = id; self.title = title; self.projectId = projectId } }

    public static func suggestions(projects: [Project], sessions: [Session], currentSessionID: String,
                                   activeMentionIDs: Set<String>, query: String, abilities: [Ability] = []) -> [ComposerMentionSuggestion] {
        guard activeMentionIDs.count < ComposerShellMetrics.maximumMentions else { return [] }
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let available = sessions.filter { $0.id != currentSessionID }
        let byProject = Dictionary(grouping: available, by: { $0.projectId ?? "" })
        let projectIDs = Set(projects.map(\.id))
        func session(_ candidate: Session, projectName: String?) -> ComposerMentionSuggestion {
            ComposerMentionSuggestion(kind: .session, targetId: candidate.id, displayName: candidate.title,
                                      detail: projectName.map { "Session · Project: \($0)" } ?? "Session")
        }
        var all: [ComposerMentionSuggestion] = []
        for project in projects {
            all.append(ComposerMentionSuggestion(kind: .project, targetId: project.id, displayName: project.name, detail: "Project"))
            all.append(contentsOf: (byProject[project.id] ?? []).map { session($0, projectName: project.name) })
        }
        all.append(contentsOf: available.filter { !projectIDs.contains($0.projectId ?? "") }.map { session($0, projectName: nil) })
        all.append(contentsOf: abilities.filter { $0.kind == .skill || $0.kind == .mcp }.map {
            ComposerMentionSuggestion(kind: $0.kind, targetId: $0.id, displayName: $0.name,
                detail: $0.kind == .skill ? "Skill" : "MCP")
        })
        return all.filter { candidate in
            !activeMentionIDs.contains(candidate.id)
                && (needle.isEmpty
                    || candidate.displayName.localizedCaseInsensitiveContains(needle)
                    || candidate.targetId.localizedCaseInsensitiveContains(needle)
                    || candidate.detail.localizedCaseInsensitiveContains(needle))
        }
    }
}

public enum ComposerMentionMenuMetrics {
    public static let width: CGFloat = 360
    public static let minimumHeight: CGFloat = 180
    public static let maximumHeight: CGFloat = 326
    private static let headerHeight: CGFloat = 38
    private static let rowHeight: CGFloat = 40
    private static let maximumVisibleRows = 7

    public static func height(candidateCount: Int) -> CGFloat {
        let visibleRows = min(max(candidateCount, 0), maximumVisibleRows)
        let contentHeight = headerHeight + CGFloat(visibleRows) * rowHeight + 8
        return min(maximumHeight, max(minimumHeight, contentHeight))
    }
}

// MARK: - Palette

/// Composer tints (the desktop `CorptiePalette` values) so hosts colour their own leaves consistently.
public enum ComposerPalette {
    static let modelAccent = adaptive(light: (120/255, 80/255, 231/255), dark: (179/255, 155/255, 1))
    public static let softBlue = adaptive(light: (0.28, 0.45, 0.70), dark: (0.50, 0.64, 0.82))
    public static let primaryText = adaptive(light: (0.10, 0.12, 0.13), dark: (0.94, 0.96, 0.96))
    public static let secondaryText = adaptive(light: (0.24, 0.27, 0.29), dark: (0.78, 0.82, 0.84))

    public static var surface: Color {
        #if canImport(UIKit)
        Color(uiColor: .systemBackground)
        #else
        Color(nsColor: .textBackgroundColor)
        #endif
    }

    private static func adaptive(light: (Double, Double, Double), dark: (Double, Double, Double)) -> Color {
        #if canImport(UIKit)
        Color(uiColor: UIColor { trait in
            let c = trait.userInterfaceStyle == .dark ? dark : light
            return UIColor(red: c.0, green: c.1, blue: c.2, alpha: 1)
        })
        #else
        Color(nsColor: NSColor(name: nil) { appearance in
            let isDark = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            let c = isDark ? dark : light
            return NSColor(calibratedRed: c.0, green: c.1, blue: c.2, alpha: 1)
        })
        #endif
    }
}

// MARK: - Views

/// Shared circular control surface for the conversation composer and header.
/// The system owns the Liquid Glass rendering on macOS/iOS 26; older systems
/// retain a lightweight material surface without adding a separate backdrop.
public struct ConversationGlassControlSurface: ViewModifier {
    @Environment(\.solidConversationChrome) private var solid
    private let tint: Color?

    public init(tint: Color? = nil) { self.tint = tint }

    @ViewBuilder
    public func body(content: Content) -> some View {
        if solid {
            content.background((tint ?? Color.secondary).opacity(0.10), in: Circle())
        } else if #available(macOS 26.0, iOS 26.0, *) {
            if let tint {
                content.glassEffect(.regular.tint(tint.opacity(0.18)).interactive(), in: .circle)
            } else {
                content.glassEffect(.regular.interactive(), in: .circle)
            }
        } else {
            content
                .background {
                    Circle().fill(.ultraThinMaterial)
                    if let tint { Circle().fill(tint.opacity(0.10)) }
                }
        }
    }
}

public extension View {
    func conversationGlassControl(tint: Color? = nil) -> some View {
        modifier(ConversationGlassControlSurface(tint: tint))
    }
}

/// Paint the focus state on the composer background without changing the editor bounds.
public struct ComposerShellSurface: ViewModifier {
    private let isFocused: Bool
    public init(isFocused: Bool) { self.isFocused = isFocused }

    public func body(content: Content) -> some View {
        content.background {
            RoundedRectangle(cornerRadius: ComposerShellMetrics.cornerRadius, style: .continuous)
                .fill(isFocused ? WorkbenchCanvasSurface.defaultColor : ComposerPalette.surface)
                .shadow(color: .black.opacity(0.08), radius: 4, y: 1)
        }
    }
}

/// The creation surface supplies the same typography for both destinations.
public struct ConversationCreationTitle<Logo: View>: View {
    private let projectTitle: ClientProjectTitle?
    private let chatTitle: String
    private let logo: (CGFloat) -> Logo

    public init(projectTitle: ClientProjectTitle?, chatTitle: String, @ViewBuilder logo: @escaping (CGFloat) -> Logo) {
        self.projectTitle = projectTitle
        self.chatTitle = chatTitle
        self.logo = logo
    }

    public var body: some View {
        let title = projectTitle ?? ClientProjectTitle(chatTitle)
        HStack(spacing: 8) {
            if projectTitle != nil {
                logo(ceil(creationTitleSize / ObjectiveAvatarGeometry.visualScale))
                    .accessibilityHidden(true)
            }
            ProjectTitleLabel(title)
                .lineLimit(1)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(title.plainText)
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("conversation-creation-title")
        }
        .help(title.plainText)
    }
}

private let creationTitleSize: CGFloat = 26

public extension EnvironmentValues {
    /// The mobile host already knows the available width, including in Split View.
    @Entry var compactCreationControls = false
}

/// Shared welcome layout for a new chat or project task.
public struct ConversationCreationSurface<Title: View, Composer: View, Destination: View, Notice: View>: View {
    @Environment(\.compactCreationControls) private var compact
    @ViewBuilder public let title: () -> Title
    @ViewBuilder public let composer: () -> Composer
    @ViewBuilder public let destination: () -> Destination
    @ViewBuilder public let notice: () -> Notice

    public init(@ViewBuilder title: @escaping () -> Title, @ViewBuilder composer: @escaping () -> Composer,
                @ViewBuilder destination: @escaping () -> Destination, @ViewBuilder notice: @escaping () -> Notice) {
        self.title = title
        self.composer = composer
        self.destination = destination
        self.notice = notice
    }

    public var body: some View {
        VStack(spacing: compact ? 20 : 28) {
            title().font(.system(size: creationTitleSize, weight: .semibold))
            VStack(spacing: 0) {
                composer()
                destination().padding(.horizontal, compact ? 10 : 16).padding(.vertical, compact ? 2 : 10)
            }
            .background(Color.primary.opacity(0.035), in: RoundedRectangle(cornerRadius: 20))
            notice()
        }
    }
}

/// The same compact glass module surrounds the status row and editor on both clients.
public struct ConversationComposerChrome<Header: View, Content: View>: View {
    private let header: Header
    private let content: Content
    private let verticalPadding: CGFloat
    private let contentSpacing: CGFloat
    private let headerAtBottom: Bool

    public init(verticalPadding: CGFloat = 6, contentSpacing: CGFloat = 2, headerAtBottom: Bool = false,
                @ViewBuilder header: () -> Header, @ViewBuilder content: () -> Content) {
        self.header = header()
        self.content = content()
        self.verticalPadding = verticalPadding
        self.contentSpacing = contentSpacing
        self.headerAtBottom = headerAtBottom
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: contentSpacing) {
            if !headerAtBottom { header.padding(.horizontal, ComposerShellMetrics.toolbarInset) }
            content
            if headerAtBottom { header.padding(.horizontal, ComposerShellMetrics.toolbarInset) }
        }
        .padding(.horizontal, 6)
        .padding(.vertical, verticalPadding)
        .frame(minWidth: 0, maxWidth: .infinity)
        .modifier(ConversationComposerGlassSurface())
    }
}

private struct ConversationComposerGlassSurface: ViewModifier {
    func body(content: Content) -> some View {
        #if os(macOS)
        content
            .shortcutCardBackground(RoundedRectangle(cornerRadius: 20, style: .continuous))
            .environment(\.colorScheme, .light)
            .environment(\.solidConversationChrome, true)
        #else
        content.modifier(ConversationFunctionalGlassSurface(cornerRadius: 20, adaptsToSkin: true))
        #endif
    }
}

/// Hosts supply their native editor and actions; spacing, border and model placement are shared.
public struct ConversationComposerEditorRow<Attachments: View, Editor: View, Send: View, More: View, Model: View>: View {
    private let showsAttachments: Bool
    private let showsModel: Bool
    private let attachments: Attachments
    private let editor: Editor
    private let send: Send
    private let more: More
    private let model: Model

    public init(showsAttachments: Bool, showsModel: Bool,
                @ViewBuilder attachments: () -> Attachments,
                @ViewBuilder editor: () -> Editor,
                @ViewBuilder send: () -> Send,
                @ViewBuilder more: () -> More,
                @ViewBuilder model: () -> Model) {
        self.showsAttachments = showsAttachments
        self.showsModel = showsModel
        self.attachments = attachments()
        self.editor = editor()
        self.send = send()
        self.more = more()
        self.model = model()
    }

    public var body: some View {
        row
            .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private var row: some View {
        #if os(macOS)
        ComposerEditorRowLayout { rowContent }
        #else
        HStack(spacing: 8) { rowContent }
        #endif
    }

    @ViewBuilder private var rowContent: some View {
            VStack(alignment: .leading, spacing: 0) {
                if showsAttachments { attachments }
                HStack(spacing: 2) {
                    editor
                        .frame(minWidth: 0, maxWidth: .infinity)
                        .padding(.leading, 10)
                        .padding(.trailing, 2)
                        .layoutPriority(-1)
                    send
                    more.padding(.trailing, 4)
                }
            }
            .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
            .corptieFieldBackground(cornerRadius: ComposerShellMetrics.cornerRadius)
            if showsModel { model.fixedSize(horizontal: true, vertical: false) }
    }
}

/// Repositions the same editor and model views; unlike switching two view
/// trees, crossing the breakpoint cannot recreate NSTextView or lose its focus.
public struct ComposerEditorRowLayout: Layout {
    private var spacing: CGFloat { compact ? 4 : 8 }
    private let minimumEditorWidth: CGFloat
    private let minimumControlsWidth: CGFloat
    private let preservesLeadingContentWidth: Bool
    private let compact: Bool

    public init(minimumEditorWidth: CGFloat = 176, minimumControlsWidth: CGFloat = 0,
                preservesLeadingContentWidth: Bool = false, compact: Bool = false) {
        self.minimumEditorWidth = minimumEditorWidth
        self.minimumControlsWidth = minimumControlsWidth
        self.preservesLeadingContentWidth = preservesLeadingContentWidth
        self.compact = compact
    }

    private func measure(width: CGFloat, subviews: Subviews)
        -> (editor: CGSize, model: CGSize, stacked: Bool, total: CGSize) {
        guard !subviews.isEmpty else { return (.zero, .zero, false, .zero) }
        let leadingWidth = preservesLeadingContentWidth
            ? max(minimumEditorWidth, subviews[0].sizeThatFits(.unspecified).width) : minimumEditorWidth
        var model = subviews.count > 1 ? subviews[1].sizeThatFits(.unspecified) : .zero
        let available = width - leadingWidth - spacing
        if compact, subviews.count > 1, available > 0, model.width > available {
            // Keep the full model group on the next row if its minimum width cannot fit.
            let fitted = subviews[1].sizeThatFits(.init(width: available, height: nil))
            if fitted.width <= available { model = fitted }
        }
        let modelWidth = min(width, model.width)
        let stacked = subviews.count > 1 && available < max(modelWidth, minimumControlsWidth)
        let editorWidth = subviews.count < 2 || stacked ? width : max(0, width - modelWidth - spacing)
        let editor = subviews[0].sizeThatFits(.init(width: editorWidth, height: nil))
        let height = stacked ? editor.height + spacing + model.height : max(editor.height, model.height)
        return (CGSize(width: editorWidth, height: editor.height),
                CGSize(width: modelWidth, height: model.height), stacked, CGSize(width: width, height: height))
    }

    public func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width.flatMap { $0.isFinite ? max(0, $0) : nil } ?? 384
        return measure(width: width, subviews: subviews).total
    }

    public func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard !subviews.isEmpty else { return }
        let plan = measure(width: max(0, bounds.width), subviews: subviews)
        let editorY = plan.stacked ? bounds.minY : bounds.minY + (plan.total.height - plan.editor.height) / 2
        subviews[0].place(at: CGPoint(x: bounds.minX, y: editorY), anchor: .topLeading,
                          proposal: .init(width: plan.editor.width, height: plan.editor.height))
        if subviews.count > 1 {
            let modelY = plan.stacked ? bounds.minY + plan.editor.height + spacing
                : bounds.minY + (plan.total.height - plan.model.height) / 2
            subviews[1].place(at: CGPoint(x: bounds.maxX - plan.model.width, y: modelY), anchor: .topLeading,
                              proposal: .init(width: plan.model.width, height: plan.model.height))
        }
    }
}

/// 24pt tinted circle inside a 28pt slot: the send / more glyphs of the composer.
public struct ComposerActionGlyph: View {
    private let systemName: String
    private let tint: Color
    private let isBusy: Bool
    private let weight: Font.Weight
    private let showsSurface: Bool

    public init(systemName: String, tint: Color, isBusy: Bool = false, weight: Font.Weight = .bold,
                showsSurface: Bool = true) {
        self.systemName = systemName
        self.tint = tint
        self.isBusy = isBusy
        self.weight = weight
        self.showsSurface = showsSurface
    }

    public var body: some View {
        Group {
            if isBusy {
                ProgressView().controlSize(.small)
            } else {
                Image(systemName: systemName).font(.system(size: 10, weight: weight))
            }
        }
        .frame(width: ComposerShellMetrics.actionGlyphEdge, height: ComposerShellMetrics.actionGlyphEdge)
        .background {
            if showsSurface { Circle().fill(tint.opacity(0.14)) }
        }
        .frame(width: ComposerShellMetrics.actionHitEdge, height: ComposerShellMetrics.actionHitEdge)
        .foregroundStyle(tint)
        .contentShape(Circle())
    }
}

/// Both composers use the same source order. Only the host presents a picker.
public struct ComposerAttachmentMenuItems: View {
    let choosePhotos: (() -> Void)?
    let photosEnabled: Bool
    let chooseFiles: () -> Void
    let filesEnabled: Bool
    private let disabledReason: String?
    let takeScreenshot: (() -> Void)?
    private let screenshotDisabledReason: String?
    let importing: Bool

    public init(choosePhotos: (() -> Void)? = nil, photosEnabled: Bool = true,
                chooseFiles: @escaping () -> Void, filesEnabled: Bool = true,
                takeScreenshot: (() -> Void)? = nil, screenshotDisabledReason: String? = nil,
                importing: Bool = false, disabledReason: String? = nil) {
        self.choosePhotos = choosePhotos
        self.photosEnabled = photosEnabled
        self.chooseFiles = chooseFiles
        self.filesEnabled = filesEnabled
        self.takeScreenshot = takeScreenshot
        self.screenshotDisabledReason = screenshotDisabledReason
        self.importing = importing
        self.disabledReason = disabledReason
    }

    public var body: some View {
        if let choosePhotos {
            Button(action: choosePhotos) {
                Label {
                    Text(importing ? "正在导入图片…" : "从照片选择", bundle: .module)
                } icon: { Image(systemName: "photo.on.rectangle") }
            }
            .accessibilityIdentifier("composer.choose-photos")
            .accessibilityHint(Text(verbatim: photosEnabled ? "" : disabledReason ?? ""))
            .disabled(!photosEnabled || importing)
        }
        Button(action: chooseFiles) {
            Label { Text("从文件选择", bundle: .module) } icon: { Image(systemName: "folder") }
        }
        .accessibilityIdentifier("composer.choose-files")
        .accessibilityHint(Text(verbatim: filesEnabled ? "" : disabledReason ?? ""))
        .disabled(!filesEnabled || importing)
        if let takeScreenshot {
            Button(action: takeScreenshot) {
                Label { Text("截图", bundle: .module) } icon: { Image(systemName: "camera.viewfinder") }
            }
            .accessibilityIdentifier("composer.screenshot")
            .disabled(screenshotDisabledReason != nil || importing)
            .help(screenshotDisabledReason.map { Text(verbatim: $0) } ?? Text("截图", bundle: .module))
        }
    }
}

/// Label of the model menu: compact model name plus reasoning short code.
public struct ComposerModelMenuLabel: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.solidConversationChrome) private var solid
    private let modelLabel: String
    private let reasoningShortLabel: String
    private let reasoningLabels: [String]
    private let isBusy: Bool
    private let isFast: Bool
    private let maxWidth: CGFloat
    private let showsSurface: Bool
    private let presentation: ComposerModelMenuPresentation
    private let reservesNameSpace: Bool

    public init(modelLabel: String, reasoningShortLabel: String, isBusy: Bool, maxWidth: CGFloat,
                showsSurface: Bool = true, presentation: ComposerModelMenuPresentation = .compact,
                isFast: Bool = false, reasoningLabels: [String] = [], reservesNameSpace: Bool = false) {
        self.reservesNameSpace = reservesNameSpace
        self.presentation = presentation
        self.isFast = isFast
        self.modelLabel = modelLabel
        self.reasoningShortLabel = reasoningShortLabel
        self.reasoningLabels = reasoningLabels
        self.isBusy = isBusy
        self.maxWidth = maxWidth
        self.showsSurface = showsSurface
    }

    public var body: some View {
        let shape = RoundedRectangle(cornerRadius: ComposerShellMetrics.modelMenuCornerRadius,
                                     style: .continuous)
        if showsSurface {
            if solid { labelContent.background(Color.secondary.opacity(0.10), in: shape) }
            else if #available(macOS 26.0, iOS 26.0, *) {
                labelContent.glassEffect(.regular.interactive(), in: shape)
            } else {
                labelContent
                    .background(.ultraThinMaterial, in: shape)
            }
        } else {
            labelContent
        }
    }

    private var labelContent: some View {
        Group {
            if presentation == .regular {
                // Inline desktop buttons inset the entire logo and text group.
                menuText
                    .padding(.horizontal, showsSurface ? 8 : 0)
                    .frame(maxWidth: maxWidth, alignment: .leading)
            } else {
                menuText
                    .frame(maxWidth: maxWidth)
                    .padding(.horizontal, showsSurface ? 8 : 2)
            }
        }
        .frame(height: ComposerShellMetrics.modelMenuHeight)
        .help(modelLabel)
    }

    private var menuText: some View {
        HStack(spacing: 4) {
            if isBusy && presentation == .compact { activity }
            if isFast {
                Image(systemName: "bolt.fill").font(.caption)
                    .foregroundStyle(ComposerPalette.modelAccent)
                    .accessibilityHidden(true)
            }
            Text(presentation == .regular ? modelLabel : ComposerModelLabel.compact(modelLabel))
                .font(.system(size: presentation == .regular ? 13.5 : 10, weight: .semibold, design: .rounded))
                .lineLimit(1)
                .truncationMode(.tail)
                #if os(macOS)
                // A regular model name gets a stable proposal, including the
                // pending spinner (16 pt plus spacing). Narrow toolbars may compress it.
                .frame(minWidth: reservesNameSpace ? 0 : nil,
                       idealWidth: reservesNameSpace ? (isBusy ? 80 : 100) : nil,
                       maxWidth: reservesNameSpace ? .infinity : nil, alignment: .leading)
                .contentTransition(.opacity)
                .animation(reduceMotion ? nil : .easeInOut(duration: 0.16), value: modelLabel)
                #endif
            if !reasoningShortLabel.isEmpty {
                ComposerReasoningIndicator(value: reasoningShortLabel, labels: reasoningLabels,
                                           height: presentation == .regular ? 18 : 13,
                                           fontSize: presentation == .regular ? 13.5 : 9)
                    .font(presentation == .regular ? .system(size: 13.5, weight: .medium, design: .rounded)
                                                  : .system(size: 9, weight: .bold, design: .rounded))
                    .foregroundStyle(presentation == .regular ? Color.secondary : ComposerPalette.secondaryText)
                    .lineLimit(1)
                    .layoutPriority(1)
            }
            if isBusy && presentation == .regular { activity }
        }
        .foregroundStyle(ComposerPalette.primaryText)
    }

    private var activity: some View {
        ProgressView().controlSize(.small).frame(width: 16, height: 16)
    }
}

/// 48pt attachment chip with the remove badge at its top-trailing corner.
public struct ComposerAttachmentChip: View {
    private let image: Image?
    private let isMissing: Bool
    private let accessibilityName: String
    private let onRemove: () -> Void

    public init(image: Image?, isMissing: Bool = false, accessibilityName: String, onRemove: @escaping () -> Void) {
        self.image = image
        self.isMissing = isMissing
        self.accessibilityName = accessibilityName
        self.onRemove = onRemove
    }

    public var body: some View {
        ZStack(alignment: .topTrailing) {
            Group {
                if let image {
                    image.resizable().scaledToFill()
                } else {
                    Image(systemName: isMissing ? "exclamationmark.triangle" : "photo").foregroundStyle(.secondary)
                }
            }
            .frame(width: ComposerShellMetrics.attachmentChipEdge, height: ComposerShellMetrics.attachmentChipEdge)
            .background(Color.black.opacity(0.04))
            .clipShape(RoundedRectangle(cornerRadius: ComposerShellMetrics.attachmentChipCornerRadius, style: .continuous))
            .accessibilityLabel(accessibilityName)

            Button(action: onRemove) {
                Image(systemName: "xmark.circle.fill")
                    .symbolRenderingMode(.palette)
                    .foregroundStyle(.white, .black.opacity(0.66))
                    .frame(width: 22, height: 22)
                    .contentShape(Circle())
            }
            .buttonStyle(.corptieShaped)
            .offset(x: 5, y: -5)
            .accessibilityLabel(Text("Remove image", bundle: .module))
        }
        .padding(.trailing, 3)
    }
}

/// The @-mention menu: header, then a keyboard-selectable list of suggestions.
public struct ComposerMentionMenu: View {
    private let suggestions: [ComposerMentionSuggestion]
    private let selectedIndex: Int
    private let onSelect: (ComposerMentionSuggestion) -> Void

    public init(suggestions: [ComposerMentionSuggestion], selectedIndex: Int,
                onSelect: @escaping (ComposerMentionSuggestion) -> Void) {
        self.suggestions = suggestions
        self.selectedIndex = selectedIndex
        self.onSelect = onSelect
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("Mention a Project or Session", bundle: .module)
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(ComposerPalette.secondaryText)
                .padding(.horizontal, 10)
                .padding(.top, 8)

            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(spacing: 2) {
                        ForEach(Array(suggestions.enumerated()), id: \.element.id) { index, suggestion in
                            Button {
                                onSelect(suggestion)
                            } label: {
                                HStack(spacing: 8) {
                                    Image(systemName: suggestion.symbol)
                                        .frame(width: 18)
                                        .foregroundStyle(ComposerPalette.softBlue)
                                    VStack(alignment: .leading, spacing: 1) {
                                        Text(suggestion.displayName)
                                            .font(.system(size: 12, weight: .medium))
                                            .lineLimit(1)
                                        Text(suggestion.detail)
                                            .font(.system(size: 10))
                                            .foregroundStyle(ComposerPalette.secondaryText)
                                    }
                                    Spacer(minLength: 0)
                                }
                                .padding(.horizontal, 8)
                                .padding(.leading, suggestion.kind == .session ? 12 : 0)
                                .frame(height: 38)
                                .background(
                                    index == selectedIndex ? ComposerPalette.softBlue.opacity(0.12) : Color.clear,
                                    in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                                )
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.corptieContainer)
                            .id(suggestion.id)
                            .accessibilityLabel("\(suggestion.displayName), \(suggestion.detail)")
                            .accessibilityAddTraits(index == selectedIndex ? .isSelected : [])
                        }
                    }
                    .padding(.horizontal, 4)
                    .padding(.bottom, 4)
                }
                .onChange(of: selectedIndex) { _, index in
                    guard suggestions.indices.contains(index) else { return }
                    proxy.scrollTo(suggestions[index].id, anchor: .center)
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Text("Mention suggestions", bundle: .module))
    }
}
