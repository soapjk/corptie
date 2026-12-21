import SwiftUI

public struct ConversationDetailResourceMenu: View {
    @Environment(\.conversationStrings) private var strings
    public enum Kind: String, Sendable {
        case addReference, manageMemory, resources
        var title: String {
            switch self { case .addReference: "添加引用"; case .manageMemory: "记忆管理"; case .resources: "资源与审计" }
        }
        var symbol: String {
            switch self { case .addReference: "link.badge.plus"; case .manageMemory: "brain"; case .resources: "doc.text.magnifyingglass" }
        }
    }
    public struct Item: Identifiable {
        public var id: String { kind.rawValue }
        let kind: Kind
        let available: Bool
        let perform: @MainActor () -> Void
        public init(_ kind: Kind, available: Bool = true, perform: @escaping @MainActor () -> Void) {
            self.kind = kind; self.available = available; self.perform = perform
        }
    }
    let items: [Item]
    public init(items: [Item]) { self.items = items }
    public init(canAddReference: Bool, canOpenResources: Bool, addReference: @escaping @MainActor () -> Void,
                manageMemory: (@MainActor () -> Void)?, openResources: @escaping @MainActor () -> Void) {
        var items = [Item(.addReference, available: canAddReference, perform: addReference)]
        if let manageMemory { items.append(Item(.manageMemory, available: canOpenResources, perform: manageMemory)) }
        items.append(Item(.resources, available: canOpenResources, perform: openResources))
        self.items = items
    }
    public var body: some View {
        Menu {
            ForEach(items) { item in
                Button(strings(item.kind.title), systemImage: item.kind.symbol, action: item.perform).disabled(!item.available)
            }
        } label: { ConversationDetailHeaderIcon(systemName: "slider.horizontal.3") }
        .corptieIconMenuStyle().help(Text("资源管理", bundle: .module)).accessibilityLabel(Text("资源管理", bundle: .module))
    }
}
