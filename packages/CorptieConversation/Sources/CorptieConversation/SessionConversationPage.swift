import SwiftUI

/// The transcript draws down to the editor. Reserve the measured actions height
/// inside the scrolling content so the last message clears the floating controls.
public struct SessionConversationPage<Header: View, Timeline: View, Jump: View, Actions: View, Editor: View>: View {
    private let header: Header
    private let timeline: (CGFloat) -> Timeline
    private let jump: Jump
    private let actions: Actions
    private let editor: Editor
    private let jumpAlignment: Alignment
    @State private var actionsHeight: CGFloat = 0

    public init(jumpAlignment: Alignment = .bottom, @ViewBuilder header: () -> Header,
                @ViewBuilder timeline: @escaping (CGFloat) -> Timeline, @ViewBuilder jump: () -> Jump,
                @ViewBuilder actions: () -> Actions, @ViewBuilder editor: () -> Editor) {
        self.header = header()
        self.timeline = timeline
        self.jump = jump()
        self.actions = actions()
        self.editor = editor()
        self.jumpAlignment = jumpAlignment
    }

    public var body: some View {
        VStack(spacing: 0) {
            header
            timeline(actionsHeight)
                .frame(minWidth: 0, maxWidth: .infinity, minHeight: 0, maxHeight: .infinity)
                .clipped()
                .overlay(alignment: jumpAlignment) { jump.padding(.bottom, actionsHeight) }
                .overlay(alignment: .bottom) {
                    actions.frame(maxWidth: .infinity)
                        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { actionsHeight = $0 }
                }
            editor
        }
        .background(WorkbenchCanvasSurface.color)
    }
}

public struct ConversationJumpToLatestButton: View {
    public static let standardDiameter: CGFloat = 30
    let diameter: CGFloat
    let label: String
    let unread: Bool
    let action: () -> Void

    public init(diameter: CGFloat = Self.standardDiameter, label: String, unread: Bool,
                action: @escaping () -> Void) {
        self.diameter = diameter
        self.label = label
        self.unread = unread
        self.action = action
    }

    public var body: some View {
        Button(action: action) {
            Image(systemName: "arrow.down")
                .font(.system(size: diameter * 0.4, weight: .bold))
                .foregroundStyle(unread ? Color.accentColor : Color.primary)
                .frame(width: diameter, height: diameter)
                .contentShape(Circle())
        }
        .buttonStyle(.corptieCircle)
        .platformGlassSurface(in: Circle(), interactive: true, variant: .regular)
        #if os(macOS)
        .backgroundStyle(ConversationControlFill())
        #endif
        .help(label)
        .accessibilityLabel(label)
        .accessibilityIdentifier("conversation-jump-to-latest")
    }
}

public struct ConversationWelcomeContent: View {
    let title: String
    let subtitle: String?
    let symbol: String
    let emphasizesSubtitle: Bool

    public init(title: String, subtitle: String? = nil, symbol: String = "text.bubble",
                emphasizesSubtitle: Bool = false) {
        self.title = title
        self.subtitle = subtitle
        self.symbol = symbol
        self.emphasizesSubtitle = emphasizesSubtitle
    }

    public var body: some View {
        VStack(spacing: 12) {
            Image(systemName: symbol)
                .font(.system(size: 28, weight: .light))
                .foregroundStyle(.secondary)
                .accessibilityHidden(true)
            Text(title).font(.title2.bold()).accessibilityAddTraits(.isHeader)
            if let subtitle {
                Text(subtitle)
                    .font(emphasizesSubtitle ? .title3 : .subheadline)
                    .foregroundStyle(emphasizesSubtitle ? Color.primary : Color.secondary)
                    .lineSpacing(emphasizesSubtitle ? 4 : 0)
            }
        }
        .multilineTextAlignment(.center)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("conversation.welcome")
    }
}
