import SwiftUI
import CorptieClientCore
import CoreTransferable
import UniformTypeIdentifiers

/// Recommendations are always displayed inside the wrapping shortcut panel.
public struct ConversationQuickMessages: View {
    @Environment(\.conversationStrings) private var strings
    public enum Interaction {
        case click
        case touch(scope: String, hint: () -> Void)
    }
    let interaction: Interaction
    let items: [ClientQuickMessage]
    let enabled: Bool
    let send: (String) -> Void
    init(items: [ClientQuickMessage], enabled: Bool, interaction: Interaction = .click,
         send: @escaping (String) -> Void) {
        self.items = items
        self.enabled = enabled
        self.interaction = interaction
        self.send = send
    }

    public var body: some View {
        ScrollView(.vertical) {
            ResourceToolbarLayout { buttons }.padding(3)
        }
        .frame(maxHeight: 260)
        .fixedSize(horizontal: false, vertical: true)
        #if os(macOS)
        // Let the outer shadows fade past the 3 pt content padding without changing wrapping.
        .scrollClipDisabled()
        .clipShape(Rectangle().inset(by: -5))
        #endif
        .accessibilityIdentifier("conversation-quick-messages")
    }

    private var buttons: some View {
        ForEach(items) { item in
            let text = Self.messageText(item, strings: strings)
            chip(text)
                .disabled(!enabled)
                .accessibilityLabel(Text("发送快捷消息：\(text)", bundle: .module))
                .accessibilityIdentifier("quick-message-\(item.id)")
        }
    }

    static func messageText(_ item: ClientQuickMessage, strings: ConversationStrings) -> String {
        guard item.scope == "default", ClientQuickMessage.defaults.contains(item) else { return item.text }
        return item.text == "继续" ? strings("Continue") : strings(item.text)
    }

    private func label(_ text: String) -> some View {
        Text(verbatim: text)
            .font(.system(size: 11, weight: .medium))
            .lineLimit(1).fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 9).frame(height: 24)
    }

    @ViewBuilder private func chip(_ text: String) -> some View {
        switch interaction {
        case let .touch(dragScope, singleTap):
            let content = label(text)
                .platformGlassSurface(in: Capsule(), interactive: true, variant: .regular)
                .frame(minHeight: 44).contentShape(Rectangle())
                .opacity(enabled ? 1 : 0.45)
                .gesture(TapGesture(count: 2).exclusively(before: TapGesture(count: 1)).onEnded { value in
                    let count: Int
                    switch value { case .first: count = 2; case .second: count = 1 }
                    switch ConversationQuickMessageDrag.tapAction(count: count, enabled: enabled) {
                    case .send: send(text)
                    case .hint: singleTap()
                    case .none: break
                    }
                })
                .accessibilityAddTraits(.isButton)
                .accessibilityAction { if enabled { send(text) } }
                .accessibilityHint(Text("双击发送快捷消息，或长按拖到消息列表发送", bundle: .module))
            if enabled {
                content.draggable(ConversationQuickMessageDrag(scope: dragScope, text: text))
            } else { content }
        case .click:
            Button { send(text) } label: { label(text).contentShape(Capsule()) }
                .buttonStyle(.corptieContainer)
                .shortcutCardBackground(Capsule())
        }
    }
}

/// A dedicated type prevents ordinary text/file drops from becoming sends.
/// Scope binds a drag to its originating host, device and Session.
public struct ConversationQuickMessageDrag: Codable, Transferable, Sendable, Equatable {
    public enum TapAction: Equatable { case none, hint, send }
    public static func tapAction(count: Int, enabled: Bool) -> TapAction {
        guard enabled else { return .none }
        return count == 2 ? .send : count == 1 ? .hint : .none
    }
    public let scope: String
    public let text: String
    public init(scope: String, text: String) { self.scope = scope; self.text = text }
    public static var transferRepresentation: some TransferRepresentation {
        CodableRepresentation(contentType: UTType(exportedAs: "com.corptie.quick-message"))
    }

    public func acceptedText(scope: String, enabled: Bool, location: CGPoint,
                             viewport: CGSize, topInset: CGFloat, bottomInset: CGFloat) -> String? {
        guard enabled, !scope.isEmpty, self.scope == scope, bottomInset > 0,
              !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, text.utf16.count <= 16000,
              location.x >= 0, location.x < viewport.width,
              location.y >= max(0, topInset), location.y < viewport.height - max(0, bottomInset)
        else { return nil }
        return text
    }
}
