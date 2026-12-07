import SwiftUI
import CorptieClientCore
#if canImport(AppKit)
import AppKit
#else
import UIKit
#endif

/// Adaptive, fully opaque user-message colors shared by SwiftUI cards,
/// attributed Markdown, and native compatibility renderers.
public enum MessageTextCardPalette {
    public enum Role: Sendable { case user, agent, commentary, collaboration }
    struct RGB: Sendable, Equatable {
        let red: Double
        let green: Double
        let blue: Double

        var relativeLuminance: Double {
            func linearized(_ component: Double) -> Double {
                component <= 0.04045
                    ? component / 12.92
                    : pow((component + 0.055) / 1.055, 2.4)
            }
            return 0.2126 * linearized(red)
                + 0.7152 * linearized(green)
                + 0.0722 * linearized(blue)
        }
    }

    static let lightUserBackground = RGB(red: 0.90, green: 0.94, blue: 0.99)
    static let darkUserBackground = RGB(red: 0.15, green: 0.20, blue: 0.29)
    static let lightUserForeground = RGB(red: 0.16, green: 0.24, blue: 0.40)
    static let darkUserForeground = RGB(red: 0.90, green: 0.94, blue: 0.99)
    static let commentaryRGB = RGB(red: 0.975, green: 0.955, blue: 0.915)
    static let agentRGB = RGB(red: 0.952, green: 0.961, blue: 0.941)

    /// Both glass tint and opaque fallback resolve from the original palette.
    /// Dark companions keep the same hue without a pale slab behind light text.
    static func backgroundRGB(for role: Role, dark: Bool) -> RGB {
        switch role {
        case .user: dark ? darkUserBackground : lightUserBackground
        case .commentary: dark ? RGB(red: 0.24, green: 0.22, blue: 0.18) : commentaryRGB
        case .agent: dark ? RGB(red: 0.17, green: 0.21, blue: 0.16) : agentRGB
        case .collaboration: dark ? RGB(red: 0.20, green: 0.20, blue: 0.29)
            : RGB(red: 0.945, green: 0.955, blue: 0.995)
        }
    }

    public static func background(for role: Role, dark: Bool) -> Color {
        let rgb = backgroundRGB(for: role, dark: dark)
        return Color(red: rgb.red, green: rgb.green, blue: rgb.blue)
    }

    static func contrastRatio(foreground: RGB, background: RGB) -> Double {
        let lighter = max(foreground.relativeLuminance, background.relativeLuminance)
        let darker = min(foreground.relativeLuminance, background.relativeLuminance)
        return (lighter + 0.05) / (darker + 0.05)
    }

    #if canImport(AppKit)
    public static let userNativeBackground = NSColor(name: nil) { appearance in
        nativeColor(for: appearance, light: lightUserBackground, dark: darkUserBackground)
    }
    public static let userNativeForeground = NSColor(name: nil) { appearance in
        nativeColor(for: appearance, light: lightUserForeground, dark: darkUserForeground)
    }
    public static let commentaryNativeBackground = NSColor(
        calibratedRed: commentaryRGB.red, green: commentaryRGB.green, blue: commentaryRGB.blue, alpha: 1)
    public static let commentaryBackground = Color(nsColor: commentaryNativeBackground)
    public static let agentNativeBackground = adaptiveNativeBackground(.agent)
    public static let adaptiveCommentaryNativeBackground = adaptiveNativeBackground(.commentary)
    public static let collaborationNativeBackground = adaptiveNativeBackground(.collaboration)

    private static func adaptiveNativeBackground(_ role: Role) -> NSColor {
        NSColor(name: nil) { appearance in
            nativeColor(for: appearance, light: backgroundRGB(for: role, dark: false),
                dark: backgroundRGB(for: role, dark: true))
        }
    }

    private static func nativeColor(for appearance: NSAppearance, light: RGB, dark: RGB) -> NSColor {
        let rgb = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? dark : light
        return NSColor(calibratedRed: rgb.red, green: rgb.green, blue: rgb.blue, alpha: 1)
    }

    public static let userBackground = Color(nsColor: userNativeBackground)
    public static let userForeground = Color(nsColor: userNativeForeground)
    #else
    public static let userNativeBackground = UIColor { traits in
        nativeColor(for: traits, light: lightUserBackground, dark: darkUserBackground)
    }
    public static let userNativeForeground = UIColor { traits in
        nativeColor(for: traits, light: lightUserForeground, dark: darkUserForeground)
    }
    public static let commentaryNativeBackground = UIColor(
        red: commentaryRGB.red, green: commentaryRGB.green, blue: commentaryRGB.blue, alpha: 1)
    public static let commentaryBackground = Color(uiColor: commentaryNativeBackground)

    private static func nativeColor(for traits: UITraitCollection, light: RGB, dark: RGB) -> UIColor {
        let rgb = traits.userInterfaceStyle == .dark ? dark : light
        return UIColor(red: rgb.red, green: rgb.green, blue: rgb.blue, alpha: 1)
    }

    public static let userBackground = Color(uiColor: userNativeBackground)
    public static let userForeground = Color(uiColor: userNativeForeground)
    #endif
}

/// Platform-neutral labels and availability for the product-owned message menu.
/// The platform decides how that menu is invoked (right-click on macOS, long-press on iPadOS).
public struct MessageTextCardMenuConfiguration {
    public let timestampTitle: String?
    public let copyTitle: String
    public let selectTextTitle: String
    public let canCopy: Bool
    public let delete: (() -> Void)?
    public let fork: (() -> Void)?
    public let cancelTitle: String
    public let cancelQueued: (() -> Void)?

    public init(timestampTitle: String?, copyTitle: String, selectTextTitle: String, canCopy: Bool = true,
                delete: (() -> Void)? = nil, cancelQueued: (() -> Void)? = nil, cancelTitle: String = "取消排队", fork: (() -> Void)? = nil) {
        self.fork = fork
        self.cancelTitle = cancelTitle
        self.timestampTitle = timestampTitle
        self.copyTitle = copyTitle
        self.selectTextTitle = selectTextTitle
        self.canCopy = canCopy
        self.delete = delete
        self.cancelQueued = cancelQueued
    }
}

private struct UserMessageContentLayout: Layout {
    let maximumHeight: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let content = subviews.first else { return .zero }
        let ideal = content.sizeThatFits(.init(width: proposal.width, height: nil))
        return CGSize(width: ideal.width, height: min(ideal.height, maximumHeight))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews.first?.place(at: bounds.origin, anchor: .topLeading, proposal: .init(bounds.size))
    }
}

/// Shared visual body for ordinary text messages. TextKit, Markdown parsing,
/// measurement, link handling and clipboard access are injected platform leaves.
/// No workspace observation, network calls, timers or implicit animations.
public struct MessageTextCard<Content: View>: View {
    @Environment(\.colorScheme) private var colorScheme
    public enum Role: Sendable { case user, agent, commentary }
    private var contentTopInset: CGFloat = MessageCardMetrics.contentInset
    private let role: Role
    private let surfaceRole: ConversationSurfaceRole?
    private let messageID: String
    private let timestamp: String
    private let showsActions: Bool
    private let actionsAlwaysVisible: Bool
    private let cardWidth: CGFloat?
    private let cardHeight: CGFloat?
    private let status: UserMessageStatusPresentation?
    private let scrollsContent: Bool
    private var showFailure: (() -> Void)? = nil
    private var resend: (() -> Void)? = nil
    private let rendersStatusGlow: Bool
    private let copy: () -> Void
    private let contextMenu: MessageTextCardMenuConfiguration?
    private let content: (Binding<Bool>) -> Content
    @State private var hovering = false
    @State private var selectingText = false
    @State private var confirmingDeletion = false

    public init(messageID: String, role: Role, timestamp: String, showsActions: Bool,
                actionsAlwaysVisible: Bool, cardWidth: CGFloat? = nil, cardHeight: CGFloat? = nil,
                status: UserMessageStatusPresentation? = nil, rendersStatusGlow: Bool = true,
                surfaceRole: ConversationSurfaceRole? = nil, scrollsContent: Bool = false,
                contentTopInset: CGFloat = MessageCardMetrics.contentInset,
                copy: @escaping () -> Void, @ViewBuilder content: @escaping () -> Content) {
        self.messageID = messageID; self.role = role; self.timestamp = timestamp; self.showsActions = showsActions
        self.actionsAlwaysVisible = actionsAlwaysVisible
        self.cardWidth = cardWidth; self.cardHeight = cardHeight
        self.status = status
        self.contentTopInset = max(0, contentTopInset)
        self.rendersStatusGlow = rendersStatusGlow
        self.surfaceRole = surfaceRole
        self.scrollsContent = scrollsContent
        self.copy = copy
        self.contextMenu = nil
        self.content = { _ in content() }
    }

    /// Creates a card whose product menu owns the default context interaction.
    /// `content` receives a card-local binding that becomes true only after the
    /// user explicitly chooses the menu's text-selection action.
    public init(messageID: String, role: Role, timestamp: String, showsActions: Bool,
                actionsAlwaysVisible: Bool, cardWidth: CGFloat? = nil, cardHeight: CGFloat? = nil,
                status: UserMessageStatusPresentation? = nil, resend: (() -> Void)? = nil, showFailure: (() -> Void)? = nil, surfaceRole: ConversationSurfaceRole? = nil, scrollsContent: Bool = false,
                contentTopInset: CGFloat = MessageCardMetrics.contentInset,
                contextMenu: MessageTextCardMenuConfiguration?,
                copy: @escaping () -> Void,
                @ViewBuilder content: @escaping (Binding<Bool>) -> Content) {
        self.messageID = messageID; self.role = role; self.timestamp = timestamp; self.showsActions = showsActions
        self.actionsAlwaysVisible = actionsAlwaysVisible
        self.cardWidth = cardWidth; self.cardHeight = cardHeight
        self.status = status
        self.contentTopInset = max(0, contentTopInset)
        self.resend = resend
        self.showFailure = showFailure
        self.contextMenu = contextMenu
        self.rendersStatusGlow = false
        self.surfaceRole = surfaceRole
        self.scrollsContent = scrollsContent
        self.copy = copy
        self.content = content
    }

    public var body: some View {
        Group {
            if let contextMenu, !selectingText {
                #if os(iOS)
                cardBody
                    .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .contentShape(.contextMenuPreview, RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .contextMenu {
                        contextMenuContent(contextMenu)
                    } preview: {
                        // A separately hosted native preview is not captured
                        // from the clipped scroll viewport. Build it only when
                        // requested, without a second resident message list.
                        cardBody.fixedSize(horizontal: false, vertical: true)
                    }
                #else
                cardBody
                    .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .contextMenu { contextMenuContent(contextMenu) }
                #endif
            } else {
                cardBody
            }
        }
        .accessibilityActions {
            if let contextMenu {
                if contextMenu.canCopy {
                    Button(contextMenu.copyTitle, action: copy)
                }
                if !selectingText {
                    Button(contextMenu.selectTextTitle) { selectingText = true }
                }
            }
        }
        .onChange(of: messageID) {
            hovering = false
            selectingText = false
            confirmingDeletion = false
        }
        .confirmationDialog("删除这条消息？", isPresented: $confirmingDeletion, titleVisibility: .visible) {
            if let delete = contextMenu?.delete { Button("删除", role: .destructive, action: delete) }
            Button("取消", role: .cancel) {}
        } message: {
            Text("服务端确认未交给模型的消息将从所有设备移除，无法恢复。尚未发出的消息只需清理本机记录。")
        }
    }

    @ViewBuilder
    private var fittedContent: some View {
        if role == .user && cardHeight == nil {
            // Intrinsic hosts measure through their existing text cache; only
            // overflowing cards need the second, scrollable presentation.
            UserMessageContentLayout(maximumHeight: MessageCardMetrics.maximumUserCardHeight
                - MessageCardMetrics.contentInset - contentTopInset) {
                ViewThatFits(in: .vertical) {
                    content($selectingText).fixedSize(horizontal: false, vertical: true)
                    scrollableContent
                }
            }
        } else if scrollsContent {
            scrollableContent
        } else {
            content($selectingText)
        }
    }

    private var scrollableContent: some View {
        ScrollView(.vertical) {
            content($selectingText).frame(maxWidth: .infinity, alignment: .leading)
        }
        .scrollIndicators(.automatic)
        .accessibilityIdentifier("chat.timeline.user-message-scroll")
        .id(messageID)
    }

    private var cardBody: some View {
        VStack(alignment: role == .user ? .trailing : .leading, spacing: 2) {
            fittedContent
                .padding(.horizontal, MessageCardMetrics.contentInset)
                .padding(.bottom, MessageCardMetrics.contentInset)
                .padding(.top, contentTopInset)
                .frame(width: cardWidth, height: cardHeight, alignment: .leading)
                .modifier(ConversationContentSurface(cornerRadius: 14,
                    tint: background, fallback: background, isMessage: true,
                    role: surfaceRole ?? (role == .user ? .user : .assistant)))
                .accessibilityIdentifier("message-card-\(messageID)")
                .background {
                    if rendersStatusGlow, let status {
                        MessageStatusGlow(status: status)
                    }
                }
                .overlay(alignment: .bottomLeading) {
                    if role == .user, resend != nil || showFailure != nil || status?.kind == .processingFailed || status?.kind == .deliveryFailed {
                        FailedMessageResendButton(resend: resend, showFailure: showFailure, reason: status?.failureReason).id(messageID)
                    } else if role == .user, let status { UserMessageStatusIcon(status: status) }
                }
                .accessibilityValue(status?.detail(languageCode: Locale.current.language.languageCode?.identifier ?? "en") ?? "")
            if showsActions {
                HStack(spacing: 6) {
                    if showsActions {
                        if !timestamp.isEmpty {
                            Text(timestamp).font(.system(size: 9, weight: .medium))
                                .foregroundStyle(Color(red: 0.38, green: 0.41, blue: 0.43))
                                .lineLimit(1)
                        }
                        Button(action: copy) {
                            Image(systemName: "doc.on.doc").frame(width: 22, height: 22)
                        }
                        .buttonStyle(.plain)
                        .help("复制消息")
                        .accessibilityLabel("复制消息")
                        .accessibilityIdentifier("chat.timeline.copy")
                        .opacity(actionsAlwaysVisible || hovering ? 1 : 0)
                        .accessibilityHidden(!actionsAlwaysVisible && !hovering)
                    }
                }
                .padding(.horizontal, 2)
                .frame(height: 22)
                .fixedSize(horizontal: true, vertical: false)
            }
        }
        .onHover { hovering = $0 }
    }

    @ViewBuilder
    private func contextMenuContent(_ configuration: MessageTextCardMenuConfiguration) -> some View {
        if let status {
            Text(status.detail(languageCode: Locale.current.language.languageCode?.identifier ?? "en"))
        }
        if let cancel = configuration.cancelQueued {
            Button(role: .destructive, action: cancel) {
                Label(configuration.cancelTitle, systemImage: "xmark.circle")
            }
            .accessibilityIdentifier("chat.timeline.context.cancel-queued")
        }
        if let timestampTitle = configuration.timestampTitle, !timestampTitle.isEmpty {
            Button(action: {}) {
                Label(timestampTitle, systemImage: "clock")
            }
            .disabled(true)
            .accessibilityIdentifier("chat.timeline.context.timestamp")
            Divider()
        }
        if configuration.canCopy {
            Button(action: copy) {
                Label(configuration.copyTitle, systemImage: "doc.on.doc")
            }
            .accessibilityIdentifier("chat.timeline.context.copy")
        }
        #if !os(macOS)
        Button {
            selectingText = true
        } label: {
            Label(configuration.selectTextTitle, systemImage: "text.cursor")
        }
        .accessibilityIdentifier("chat.timeline.context.select-text")
        #endif
        if let fork = configuration.fork {
            Button(action: fork) { Label("创建分支会话", systemImage: "arrow.triangle.branch") }
                .accessibilityIdentifier("chat.timeline.context.fork")
        }
        if let delete = configuration.delete {
            Divider()
            Button(role: .destructive, action: { confirmingDeletion = true }) {
                Label("删除", systemImage: "trash")
            }
            .accessibilityIdentifier("chat.timeline.context.delete")
        }
    }

    private var background: Color {
        let paletteRole: MessageTextCardPalette.Role = switch role {
        case .user: .user
        case .commentary: .commentary
        case .agent: .agent
        }
        return MessageTextCardPalette.background(for: paletteRole, dark: colorScheme == .dark)
    }
}

/// The glyph straddles the lower leading curve without contributing to card size.
public struct UserMessageStatusIcon: View {
    public static let symbolSize: CGFloat = 11
    public static let targetSize: CGFloat = 16
    // At x = 3 pt the 14 pt continuous corner crosses about 6 pt above the bottom.
    public static let leadingOverhang: CGFloat = 5
    public static let bottomOverhang: CGFloat = 2

    let status: UserMessageStatusPresentation
    public init(status: UserMessageStatusPresentation) { self.status = status }
    @Environment(\.locale) private var locale

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public var body: some View {
        let detail = status.detail(languageCode: locale.language.languageCode?.identifier ?? "en")
        LiveUserMessageStatusGlyph(status: status)
            .keyframeAnimator(initialValue: CGFloat(1), trigger: status.kind) { glyph, scale in
                glyph.scaleEffect(reduceMotion ? 1 : scale)
            } keyframes: { _ in
                LinearKeyframe(0.90, duration: 0.06)
                LinearKeyframe(1.0, duration: 0.08)
            }
            .frame(width: Self.targetSize, height: Self.targetSize)
            .contentShape(Rectangle())
            .help(detail)
            .accessibilityLabel(detail)
            .offset(x: -Self.leadingOverhang, y: Self.bottomOverhang)
    }
}

/// Paint each silhouette first, then its markings in opaque ink.
public struct UserMessageStatusGlyph: View {
    public let status: UserMessageStatusPresentation
    let hidesDots: Bool
    public init(status: UserMessageStatusPresentation, hidesDots: Bool = false) {
        self.status = status
        self.hidesDots = hidesDots
    }

    public var body: some View {
        Canvas { context, size in
            context.scaleBy(x: size.width / 16, y: size.height / 16)
            let tint: Color = switch status.tone {
            case .neutral: Color(white: 0.78)
            case .amber: .orange
            case .green: .green
            case .red: .red
            }
            let ink = GraphicsContext.Shading.color(Color(white: 0.10))
            func line(_ points: [CGPoint], closed: Bool = false) -> Path {
                Path { path in
                    path.addLines(points)
                    if closed { path.closeSubpath() }
                }
            }
            func point(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: x, y: y) }
            func stroke(_ points: [CGPoint]) {
                context.stroke(line(points), with: ink,
                    style: StrokeStyle(lineWidth: 1.7, lineCap: .round, lineJoin: .round))
            }
            let fill = GraphicsContext.Shading.color(tint)
            context.fill(Path(ellipseIn: CGRect(x:0,y:0,width:16,height:16)), with: fill)
            switch status.kind {
                case .sending, .submitting: stroke([point(4,10), point(11,5), point(9,11)])
                case .preparing: stroke([point(5,4), point(11,4), point(5,12), point(11,12), point(5,4)])
                case .deliveryBlocked: stroke([point(5,8), point(11,8)])
                case .queued: stroke([point(8,3),point(8,8),point(12,10)])
                case .accepted: stroke([point(4,8),point(7,11),point(12,5)])
                case .cancelled:
                    stroke([point(5,5),point(11,11)])
                    stroke([point(11,5),point(5,11)])
                case .processingPaused, .retryStopped:
                    stroke([point(6,4),point(6,12)])
                    stroke([point(10,4),point(10,12)])
                case .uploading:
                    stroke([point(8,12),point(8,4)])
                    stroke([point(4,8),point(8,4),point(12,8)])
                case .deliveryFailed, .processingFailed:
                    stroke([point(8,3),point(8,9)])
                    context.fill(Path(ellipseIn:CGRect(x:7,y:11,width:2,height:2)), with: ink)
                case .processing, .waitingToSend, .retrying, .deliveryUnknown:
                    if hidesDots && status.kind == .processing { return }
                    let mark = status.kind == .processing ? "ellipsis" :
                        (status.kind == .deliveryUnknown ? "questionmark" : "arrow.clockwise")
                    context.draw(Text(Image(systemName: mark)).font(.system(size: 10, weight: .bold))
                        .foregroundStyle(Color(white: 0.10)), at: point(8,8))
            }
        }
        .frame(width: UserMessageStatusIcon.symbolSize, height: UserMessageStatusIcon.symbolSize)
    }
}

/// An overlay only: receipt changes must never resize a message or its neighbours.
public struct MessageStatusGlow: View {
    let status: UserMessageStatusPresentation
    @State private var visible = false

    public init(status: UserMessageStatusPresentation) { self.status = status }

    private var active: Bool { visible && status.lightPulses }
    private var color: Color {
        switch status.light {
        case .blue: .blue
        case .purple: .purple
        case .orange: .orange
        case .green: .green
        case .red: .red
        case .off: .clear
        }
    }
    /// A static glow only. A SwiftUI repeating animation here never stops once a
    /// message reaches a pulsing state: every such message keeps an animating
    /// attribute-graph node alive, re-evaluates the whole ViewGraph and forces
    /// a full-window layout on every display cycle. Status is already carried
    /// by the colour, so the pulse is pure decoration and must not own a frame.
    public var body: some View {
        RoundedRectangle(cornerRadius: 14, style: .continuous)
            .stroke(color, lineWidth: 5)
            .blur(radius: 4)
            .opacity(active ? 0.55 : 0.65)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
            .onAppear { visible = true }
            .onDisappear { visible = false }
    }
}

/// Message suggestions and row actions use the same visible controls on both hosts.
public struct ConversationMessageActions<Items: RandomAccessCollection>: View where Items.Element: Identifiable {
    private let items: Items
    private let label: (Items.Element) -> String
    private let destructive: (Items.Element) -> Bool
    private let identifier: (Items.Element) -> String
    private let perform: (Items.Element) -> Void

    public init(_ items: Items, label: @escaping (Items.Element) -> String,
                destructive: @escaping (Items.Element) -> Bool = { _ in false },
                identifier: @escaping (Items.Element) -> String, perform: @escaping (Items.Element) -> Void) {
        self.items = items
        self.label = label
        self.destructive = destructive
        self.identifier = identifier
        self.perform = perform
    }

    public var body: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 6) {
                ForEach(items) { item in
                    Button(label(item)) { perform(item) }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .tint(destructive(item) ? .red : .accentColor)
                        .accessibilityIdentifier(identifier(item))
                }
            }
        }
        .scrollIndicators(.hidden)
    }
}


private struct FailedMessageResendButton: View {
    let resend: (() -> Void)?
    let showFailure: (() -> Void)?
    let reason: String?
    private static let failureStatus = UserMessageStatusPresentation(authoritativeStatus: "failed", legacyStatus: nil)!
    @State private var confirming = false

    var body: some View {
        Button {
            if resend == nil, let showFailure { showFailure() } else { confirming = true }
        } label: {
            UserMessageStatusGlyph(status: Self.failureStatus)
                .frame(width: UserMessageStatusIcon.symbolSize, height: UserMessageStatusIcon.symbolSize)
                .frame(width: 22, height: 22)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(resend == nil ? Text("请求未完成") : Text("发送失败，重发消息"))
        #if os(macOS)
        .popover(isPresented: $confirming) {
            VStack(alignment: .leading, spacing: 10) {
                Text(resend == nil ? "请求未完成" : "确认重发这条消息？").font(.headline)
                if let reason { Text(reason).font(.caption).textSelection(.enabled) }
                HStack {
                    Button("取消") { confirming = false }
                    if let showFailure { Button("查看详情") { confirming = false; showFailure() } }
                    if let resend { Button("重发") { confirming = false; resend() } }
                }
            }
            .padding(12)
        }
        #else
        .alert(resend == nil ? "请求未完成" : "确认重发这条消息？", isPresented: $confirming) {
            Button("取消", role: .cancel) {}
            if let showFailure { Button("查看详情", action: showFailure) }
            if let resend { Button("重发", action: resend) }
        } message: {
            if let reason { Text(reason) }
        }
        #endif
    }
}
