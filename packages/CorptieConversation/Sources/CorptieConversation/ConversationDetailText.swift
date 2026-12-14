import SwiftUI

public enum CollapsibleDetailTextLayout {
    public static func isOverflowing(
        fullHeight: CGFloat,
        collapsedHeight: CGFloat,
        tolerance: CGFloat = 0.5
    ) -> Bool {
        fullHeight > collapsedHeight + tolerance
    }
}

/// A shared read-only detail text presentation that keeps long content from
/// dominating its card while still making the complete value accessible.
public struct ConversationDetailText: View {
    let text: String
    var collapsedLineLimit = 5
    var font: Font = .system(size: 12)
    var color: Color = .secondary
    var lineSpacing: CGFloat = 2

    private let expandLabel: String
    private let collapseLabel: String
    public init(text: String, collapsedLineLimit: Int = 5, font: Font = .system(size: 12),
                color: Color = .secondary, lineSpacing: CGFloat = 2,
                expandLabel: String = "展开", collapseLabel: String = "收起") {
        self.text = text; self.collapsedLineLimit = collapsedLineLimit; self.font = font
        self.color = color; self.lineSpacing = lineSpacing
        self.expandLabel = expandLabel; self.collapseLabel = collapseLabel
    }

    @State private var isExpanded = false
    @State private var fullTextHeight: CGFloat = 0
    @State private var collapsedTextHeight: CGFloat = 0

    private var isOverflowing: Bool {
        CollapsibleDetailTextLayout.isOverflowing(
            fullHeight: fullTextHeight,
            collapsedHeight: collapsedTextHeight
        )
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            renderedText
                .lineLimit(isExpanded ? nil : collapsedLineLimit)
                .background(DetailTextHeightProbe(reportsFullHeight: isExpanded))
                .background {
                    // The visible text already measures the current state.
                    // Only the other state needs a hidden SDK layout probe.
                    renderedText
                        .lineLimit(isExpanded ? collapsedLineLimit : nil)
                        .background(DetailTextHeightProbe(reportsFullHeight: !isExpanded))
                        .hidden()
                        .accessibilityHidden(true)
                }

            if isOverflowing {
                Button {
                    isExpanded.toggle()
                } label: {
                    Label(
                        isExpanded ? collapseLabel : expandLabel,
                        systemImage: isExpanded ? "chevron.up" : "chevron.down"
                    )
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(Color.accentColor)
                }
                .buttonStyle(.corptieInline)
                .accessibilityIdentifier("collapsible-detail-text-toggle")
            }
        }
        .onPreferenceChange(FullDetailTextHeightPreferenceKey.self) {
            fullTextHeight = $0
        }
        .onPreferenceChange(CollapsedDetailTextHeightPreferenceKey.self) {
            collapsedTextHeight = $0
        }
        .onChange(of: text) { _, _ in
            isExpanded = false
        }
    }

    private var renderedText: some View {
        Text(text)
            .font(font)
            .foregroundStyle(color)
            .lineSpacing(lineSpacing)
            .fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)
    }

}

private struct DetailTextHeightProbe: View {
    let reportsFullHeight: Bool

    var body: some View {
        GeometryReader { proxy in
            if reportsFullHeight {
                Color.clear.preference(key: FullDetailTextHeightPreferenceKey.self, value: proxy.size.height)
            } else {
                Color.clear.preference(key: CollapsedDetailTextHeightPreferenceKey.self, value: proxy.size.height)
            }
        }
    }
}

private struct FullDetailTextHeightPreferenceKey: PreferenceKey {
    static let defaultValue: CGFloat = 0

    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = max(value, nextValue())
    }
}

private struct CollapsedDetailTextHeightPreferenceKey: PreferenceKey {
    static let defaultValue: CGFloat = 0

    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = max(value, nextValue())
    }
}
