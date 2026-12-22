import SwiftUI

/// The host supplies only the routes it can initiate. Each route is a separate
/// button even inside a Form row, including in the narrowest arrangement.
public struct DeviceAdditionButtons: View {
    public struct Item: Identifiable {
        public let id: DeviceConnectionRoute
        let title: String
        let detail: String
        let enabled: Bool
        let isOn: Binding<Bool>?
        let action: @MainActor () -> Void

        public init(_ route: DeviceConnectionRoute, title: String, detail: String,
                    enabled: Bool = true, isOn: Binding<Bool>? = nil, action: @escaping @MainActor () -> Void) {
            id = route
            self.title = title
            self.detail = detail
            self.enabled = enabled
            self.isOn = isOn
            self.action = action
        }

        var symbol: String {
            #if os(macOS)
            id == .lan ? "qrcode" : id.icon
            #else
            id == .lan ? "qrcode.viewfinder" : id.icon
            #endif
        }
    }

    private let items: [Item]
    #if os(iOS)
    @ScaledMetric(relativeTo: .body) private var tileWidth: CGFloat = 148
    #endif

    public init(_ items: [Item]) {
        self.items = items
    }

    public var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 12) { buttons(.wide) }
            #if os(iOS)
            HStack(spacing: 12) { buttons(.tile) }
            #endif
            VStack(spacing: 10) { buttons(.row) }
        }
        .listRowInsets(EdgeInsets())
        .listRowBackground(Color.clear)
    }

    private enum Layout { case wide, tile, row }

    private func buttons(_ layout: Layout) -> some View {
        ForEach(items) { item in
            Group {
                #if os(macOS)
                if let isOn = item.isOn {
                    Toggle(isOn: isOn) { label(item, layout) }
                        .toggleStyle(.switch).controlSize(.small)
                        .padding(.horizontal, 10)
                        .background(.quaternary.opacity(0.5), in: RoundedRectangle(cornerRadius: 7))
                } else {
                    Button { item.action() } label: { label(item, layout) }
                        .buttonStyle(.corptieAction)
                }
                #else
                Button { item.action() } label: { label(item, layout) }
                    .buttonStyle(.corptieRow)
                    .background(Color(uiColor: .secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 16))
                    .clipShape(RoundedRectangle(cornerRadius: 16))
                #endif
            }
            .disabled(!item.enabled)
            .accessibilityIdentifier("devices.add.\(item.id.rawValue)")
        }
    }

    @ViewBuilder private func label(_ item: Item, _ layout: Layout) -> some View {
        let tile = layout == .tile
        let stack = tile ? AnyLayout(VStackLayout(spacing: 8))
                         : AnyLayout(HStackLayout(spacing: 12))
        stack {
            Image(systemName: item.symbol)
                .font(.title2)
                .frame(minWidth: 28)
                .accessibilityHidden(true)
            VStack(alignment: tile ? .center : .leading, spacing: 3) {
                Text(item.title).font(.body.weight(.semibold))
                Text(item.detail).font(.footnote).foregroundStyle(.secondary)
            }
            .multilineTextAlignment(tile ? .center : .leading)
            .fixedSize(horizontal: false, vertical: true)
        }
        #if os(macOS)
        .padding(6)
        .frame(maxWidth: .infinity, minHeight: 64, alignment: .leading)
        #else
        .padding(.horizontal, tile ? 8 : 16)
        .padding(.vertical, 12)
        .frame(minWidth: layout == .row ? 0 : (tile ? tileWidth : 218),
               maxWidth: .infinity, minHeight: tile ? 112 : 80,
               alignment: tile ? .center : .leading)
        #endif
    }
}
