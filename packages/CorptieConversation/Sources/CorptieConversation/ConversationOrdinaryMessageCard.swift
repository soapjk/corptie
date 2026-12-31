import SwiftUI
import CorptieClientCore

/// Both native lists mount this card. Selection is local to its text leaf.
public struct ConversationOrdinaryMessageCard<Reply: View, Images: View, Prose: View, Handlers: View, Resources: View, Actions: View>: View {
    private let id: String
    private let fromUser: Bool
    private let commentary: Bool
    private let width: CGFloat
    private let status: UserMessageStatusPresentation?
    private let resend: (() -> Void)?
    private let surface: ConversationSurfaceRole?
    private let scrollsContent: Bool
    private let topInset: CGFloat
    private let bottomInset: CGFloat
    private let menu: MessageTextCardMenuConfiguration?
    private let source: String?
    private let copy: () -> Void
    private let reply: Reply
    private let images: () -> Images
    private let prose: (Binding<Bool>) -> Prose
    private let handlers: Handlers
    private let resources: Resources
    private let actions: Actions

    public init(id: String, fromUser: Bool, commentary: Bool, width: CGFloat, status: UserMessageStatusPresentation?,
                resend: (() -> Void)? = nil, surface: ConversationSurfaceRole?, scrollsContent: Bool = false,
                topInset: CGFloat = MessageCardMetrics.contentInset, bottomInset: CGFloat = MessageCardMetrics.contentInset,
                menu: MessageTextCardMenuConfiguration? = nil,
                source: String?, copy: @escaping () -> Void, @ViewBuilder reply: () -> Reply,
                @ViewBuilder images: @escaping () -> Images, @ViewBuilder prose: @escaping (Binding<Bool>) -> Prose,
                @ViewBuilder handlers: () -> Handlers, @ViewBuilder resources: () -> Resources,
                @ViewBuilder actions: () -> Actions) {
        self.id = id
        self.fromUser = fromUser
        self.commentary = commentary
        self.width = width
        self.status = status
        self.resend = resend
        self.surface = surface
        self.scrollsContent = scrollsContent
        self.topInset = topInset
        self.bottomInset = bottomInset
        self.menu = menu
        self.source = source
        self.copy = copy
        self.reply = reply()
        self.images = images
        self.prose = prose
        self.handlers = handlers()
        self.resources = resources()
        self.actions = actions()
    }

    public var body: some View {
        MessageTextCard(messageID: id, role: fromUser ? .user : (commentary ? .commentary : .agent),
            timestamp: "", showsActions: false, actionsAlwaysVisible: false, cardWidth: width, status: status,
            resend: resend, surfaceRole: surface, scrollsContent: scrollsContent, contentTopInset: topInset,
            contentBottomInset: bottomInset,
            contextMenu: menu, copy: copy) { selection in
            VStack(alignment: .leading, spacing: MessageCardMetrics.contentSpacing) {
                if !fromUser { reply }
                if let source {
                    Label(source, systemImage: "clock").font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                }
                if fromUser { images() }
                prose(selection)
                if fromUser { handlers } else { images() }
                resources
                actions
            }
        }
    }
}
