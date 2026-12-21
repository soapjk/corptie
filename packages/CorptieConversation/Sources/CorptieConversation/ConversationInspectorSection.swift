import SwiftUI

/// The dashboard's laid-out content height, independent of scroll offset.
public struct ConversationDetailContentHeightKey: PreferenceKey {
    public static let defaultValue: CGFloat? = nil
    public static func reduce(value: inout CGFloat?, nextValue: () -> CGFloat?) {
        if let next = nextValue() { value = max(value ?? 0, next) }
    }
}

/// One scroll owner for both platform Detail rails.
public struct ConversationDetailDashboard<Content: View>: View {
    private let content: Content
    #if os(macOS)
    @State private var scrollRouter = DetailScrollRouter()
    #endif

    public init(@ViewBuilder content: () -> Content) {
        self.content = content()
    }

    public var body: some View {
        ScrollView {
            // This rail contains a bounded dashboard whose custom layout already
            // places every card. Lazily realizing the dashboard can repeatedly
            // retire/recreate nested scroll content during Task navigation.
            VStack(alignment: .leading, spacing: 12) {
                content
            }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 12)
                .padding(.bottom, 12)
                #if os(macOS)
                .padding(.top, 2)
                #else
                .padding(.top, 12)
                #endif
                .background {
                    GeometryReader { geometry in
                        Color.clear.preference(key: ConversationDetailContentHeightKey.self,
                            value: ceil(geometry.size.height))
                    }
                }
                #if os(macOS)
                .background(DetailRailProbe(router: scrollRouter))
                .environment(\.detailScrollRouter, scrollRouter)
                #endif
        }
        .coordinateSpace(name: "conversation.detail.rail")
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(WorkbenchCanvasSurface.color)
    }
}

/// Both the standalone inspector and the desktop rail use this section order.
public struct SessionDetailSections<Primary: View, Abilities: View, Management: View, Checklist: View>: View {
    let primary: Primary
    let abilities: Abilities
    let management: Management
    let checklist: Checklist

    public init(@ViewBuilder primary: () -> Primary, @ViewBuilder abilities: () -> Abilities,
                @ViewBuilder management: () -> Management, @ViewBuilder checklist: () -> Checklist) {
        self.primary = primary()
        self.abilities = abilities()
        self.management = management()
        self.checklist = checklist()
    }

    public var body: some View {
        primary
        abilities.modifier(ConversationDetailModuleSurface())
        management
        checklist
    }
}

/// A compact pair falls back to one column before either card becomes unreadable.
public struct ConversationDetailCompactPair<Leading: View, Trailing: View>: View {
    private let leading: Leading
    private let trailing: Trailing

    public init(@ViewBuilder leading: () -> Leading, @ViewBuilder trailing: () -> Trailing) {
        self.leading = leading()
        self.trailing = trailing()
    }

    public var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .top, spacing: 8) {
                leading.frame(minWidth: 136, maxWidth: .infinity, alignment: .topLeading)
                trailing.frame(minWidth: 136, maxWidth: .infinity, alignment: .topLeading)
            }
            VStack(alignment: .leading, spacing: 12) { leading; trailing }
        }
    }
}

/// Detail uses light content material, not navigation Liquid Glass.
public struct ConversationDetailContentSurface: ViewModifier {
    private let cornerRadius: CGFloat

    public init(cornerRadius: CGFloat) {
        self.cornerRadius = cornerRadius
    }

    public func body(content: Content) -> some View {
        content.modifier(ConversationContentSurface(cornerRadius: cornerRadius, isPanel: true, allowsMaterial: false))
    }
}

/// One static material and color surface per Detail module; no nested glass.
public struct ConversationDetailModuleSurface: ViewModifier {
    @Environment(\.detailCardViewport) private var viewport

    public init() {}

    public func body(content: Content) -> some View {
        #if os(iOS)
        let padded = content.padding(.vertical, 10).frame(maxWidth: .infinity, alignment: .topLeading)
        #else
        let padded = content.padding(16).frame(maxWidth: .infinity, alignment: .topLeading)
        #endif
        Group {
            switch viewport {
            case .pagedCollection:
                ScrollView(.vertical) {
                    padded
                        #if os(macOS)
                        .modifier(DetailScrollOwnerRegistration())
                        #endif
                }
                .frame(maxHeight: 360)
                .fixedSize(horizontal: false, vertical: true)
            case .content:
                ConversationDetailBoundedScroll(maximumHeight: 360) { padded }
            case nil:
                padded
            }
        }
            #if os(iOS)
            .overlay(alignment: .bottom) { Divider() }
            #else
            .modifier(ConversationDetailContentSurface(cornerRadius: 18))
            #endif
            #if os(macOS)
            .modifier(DetailCardScrollActivation())
            #endif
    }
}

public struct ConversationDetailModuleCard<Content: View, HeaderActions: View>: View {
    @Environment(\.detailArranging) private var arranging
    private let title: String
    private let systemImage: String
    private let headerActions: HeaderActions
    private let content: Content

    public init(title: String, systemImage: String,
                @ViewBuilder headerActions: () -> HeaderActions,
                @ViewBuilder content: () -> Content) {
        self.title = title
        self.systemImage = systemImage
        self.headerActions = headerActions()
        self.content = content()
    }

    public var body: some View {
        ConversationInspectorSection(title: title, systemImage: systemImage,
            headerActions: {
                headerActions.opacity(arranging ? 0 : 1).allowsHitTesting(!arranging)
                    .accessibilityHidden(arranging)
                if arranging {
                    Image(systemName: "line.3.horizontal").foregroundStyle(.secondary)
                        .accessibilityLabel(Text("拖动卡片调整顺序", bundle: .module))
                }
            }) { content }
            .modifier(ConversationDetailModuleSurface())
    }
}

public extension ConversationDetailModuleCard where HeaderActions == EmptyView {
    init(title: String, systemImage: String, @ViewBuilder content: () -> Content) {
        self.init(title: title, systemImage: systemImage, headerActions: { EmptyView() }, content: content)
    }
}

/// The icon has a full native hit target; the owning Button or Menu supplies its accessible name.
public struct ConversationDetailHeaderIcon: View {
    public let systemName: String

    public init(systemName: String) { self.systemName = systemName }

    public var body: some View {
        Image(systemName: systemName)
            .font(.system(size: 12, weight: .semibold))
            #if os(macOS)
            .frame(width: 28, height: 28)
            #else
            .frame(width: 44, height: 44)
            #endif
            .contentShape(Rectangle())
    }
}

/// Rail framing only. Module cards own their material; the rail must not add
/// another blur or opaque canvas that hides the user's wallpaper.
public struct ConversationDetailCardSurface: ViewModifier {
    public let enabled: Bool

    public init(enabled: Bool = true) {
        self.enabled = enabled
    }

    public func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: enabled ? 12 : 0, style: .continuous)
        content
            .clipShape(shape)
            .background {
                if enabled {
                    shape.fill(Color.primary.opacity(0.055))
                }
            }
    }
}

/// Shared Detail rail content. Ownership, requests and navigation stay in the host.
public struct ConversationInspectorSection<Content: View, HeaderActions: View>: View {
    @Environment(\.detailCardDrag) private var cardDrag
    #if os(macOS)
    @Environment(\.detailCardReorderController) private var cardReorder
    #endif
    private let title: String
    private let systemImage: String
    private let headerActions: HeaderActions
    private let content: Content
    public init(title: String, systemImage: String,
                @ViewBuilder headerActions: () -> HeaderActions,
                @ViewBuilder content: () -> Content) {
        self.title = title
        self.systemImage = systemImage
        self.headerActions = headerActions()
        self.content = content()
    }
    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 6) {
                if let cardDrag {
                    #if os(macOS)
                    if let cardReorder {
                        titleLabel.modifier(DetailCardReorderHandle(controller: cardReorder, id: cardDrag.cardID))
                            .help(Text("拖动标题调整卡片顺序，按 Escape 取消", bundle: .module))
                    } else { titleLabel }
                    #else
                    titleLabel.contentShape(Rectangle()).draggable(cardDrag)
                        .accessibilityHint(Text("长按或拖动标题调整卡片顺序", bundle: .module))
                    #endif
                } else { titleLabel }
                HStack(spacing: 2) { headerActions }
                    .fixedSize(horizontal: true, vertical: false)
            }
            content
        }.frame(maxWidth: .infinity, alignment: .leading)
    }

    private var titleLabel: some View {
        Label(title, systemImage: systemImage)
            #if os(iOS)
            .font(.system(size: 13, weight: .semibold))
            #else
            .font(WorkbenchTypography.font(for: .cardTitle))
            #endif
            .foregroundStyle(.secondary)
            .lineLimit(1).truncationMode(.tail)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityAddTraits(.isHeader)
    }
}

public extension ConversationInspectorSection where HeaderActions == EmptyView {
    init(title: String, systemImage: String, @ViewBuilder content: () -> Content) {
        self.init(title: title, systemImage: systemImage, headerActions: { EmptyView() }, content: content)
    }
}

/// A single native button makes the disclosure arrow and the entire title row one hit target.
public struct ConversationDetailDisclosure<Header: View, Content: View>: View {
    @Environment(\.conversationStrings) private var strings
    @Binding private var isExpanded: Bool
    private let header: Header
    private let content: Content

    public init(isExpanded: Binding<Bool>, @ViewBuilder header: () -> Header,
                @ViewBuilder content: () -> Content) {
        _isExpanded = isExpanded
        self.header = header()
        self.content = content()
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            Button { isExpanded.toggle() } label: {
                HStack(spacing: 6) {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 9, weight: .semibold))
                        .rotationEffect(.degrees(isExpanded ? 90 : 0))
                        .accessibilityHidden(true)
                    header.frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(maxWidth: .infinity, minHeight: headerHeight, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.corptieInline)
            .accessibilityValue(isExpanded ? strings("已展开") : strings("已收起"))
            if isExpanded { content }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var headerHeight: CGFloat {
        #if os(iOS)
        44
        #else
        28
        #endif
    }
}

/// Stable property columns in regular widgets, stacked values in compact ones.
public struct ConversationDetailPropertyRow<Value: View>: View {
    private let title: String
    private let value: Value

    public init(_ title: String, @ViewBuilder value: () -> Value) {
        self.title = title
        self.value = value()
    }

    public var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Text(title).foregroundStyle(.secondary)
                .frame(width: 64, alignment: .leading)
            value.frame(maxWidth: .infinity, alignment: .leading)
        }
        .font(WorkbenchTypography.font(for: .body))
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
