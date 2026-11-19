import SwiftUI

/// A detail-list body that collapses to a compact preview and expands into a
/// bounded, scrollable viewport. Shared by artifact cards across macOS, iPad
/// and the rich server-detail path so the collapse/expand geometry is identical.
///
/// The caller builds the rows for a given visible limit; the component owns
/// only the state-to-limit mapping and the scroll container. It deliberately
/// adds no surface of its own — the surrounding module card still paints.
public struct ConversationDetailExpandableList<Rows: View>: View {
    @Binding public var isExpanded: Bool
    public let itemCount: Int
    public let collapsedCount: Int
    /// Nil keeps the expanded rows inline (the outer rail scrolls instead).
    public let expandedHeight: CGFloat?
    private let rows: (Int) -> Rows

    public init(isExpanded: Binding<Bool>, itemCount: Int,
                collapsedCount: Int = 1, expandedHeight: CGFloat? = 280,
                @ViewBuilder rows: @escaping (Int) -> Rows) {
        self._isExpanded = isExpanded
        self.itemCount = itemCount
        self.collapsedCount = collapsedCount
        self.expandedHeight = expandedHeight
        self.rows = rows
    }

    /// How many rows the current state shows. Zero when there is nothing to show.
    public var visibleCount: Int {
        isExpanded ? itemCount : min(collapsedCount, itemCount)
    }

    public var body: some View {
        if isExpanded, let height = expandedHeight {
            ScrollView(.vertical) {
                rows(visibleCount)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(height: height)
        } else {
            rows(visibleCount)
        }
    }
}

/// Whether a list warrants an expand affordance: more rows than the collapsed
/// preview, or a remote page still outstanding.
public enum ConversationDetailExpandPolicy {
    public static func canExpand(itemCount: Int, hasMore: Bool, collapsedCount: Int = 1) -> Bool {
        itemCount > collapsedCount || hasMore
    }
}
