import CorptieClientCore
import SwiftUI

/// Summary and item controls are separate native timeline rows. The host owns
/// disclosure so recycled cells and offscreen measurements see identical state.
public struct ConversationAutomationDisclosure: View {
    private let row: ConversationAutomationRow
    private let laneWidth: CGFloat
    private let toggle: () -> Void
    @Environment(\.locale) private var locale
    @Environment(\.dynamicTypeSize) private var dynamicType
    @ScaledMetric(relativeTo: .caption) private var fontSize: CGFloat = 12

    public init(row: ConversationAutomationRow, laneWidth: CGFloat, toggle: @escaping () -> Void) {
        self.row = row
        self.laneWidth = laneWidth
        self.toggle = toggle
    }

    private var minimumHeight: CGFloat {
        #if os(iOS)
        44
        #else
        26
        #endif
    }

    public var body: some View {
        let words = ConversationEventText(languageCode: locale.identifier)
        let title = row.label(words)
        let width = min(max(1, laneWidth), ConversationAutomationReceiptCard.maximumWidth)
        Group {
            switch row.content {
            case .group:
                ProcessCardLayout(expanded: row.expanded || !row.alerts.isEmpty, laneWidth: width) {
                    ConversationDisclosureButton(expanded: row.expanded, action: toggle) {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 8) {
                                Image(systemName: "square.stack").foregroundStyle(.secondary).accessibilityHidden(true)
                                Text(verbatim: title).fixedSize(horizontal: false, vertical: true)
                                chevron
                            }
                            ForEach(row.alerts.indices, id: \.self) { index in
                                let alert = row.alerts[index]
                                let status = ConversationAutomationRow.status(alert.status, words: words)
                                let message = [alert.title, status, alert.reason].compactMap { $0 }.joined(separator: " · ")
                                Label { Text(verbatim: message) } icon: { Image(systemName: "exclamationmark.triangle") }
                                    .foregroundStyle(.red).fixedSize(horizontal: false, vertical: true)
                            }
                            if row.additionalAlerts > 0 {
                                let count = row.additionalAlerts
                                Text(verbatim: words.text("另有 \(count) 项异常",
                                    count == 1 ? "1 more alert" : "\(count) more alerts"))
                                    .foregroundStyle(.red).fixedSize(horizontal: false, vertical: true)
                            }
                        }
                        .padding(.horizontal, 10).padding(.vertical, 4)
                        .frame(maxWidth: .infinity, minHeight: minimumHeight, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .modifier(ConversationContentSurface(cornerRadius: 10, tint: .secondary, tintOpacity: 0.06,
                                                         role: .process, allowsMaterial: false))
                    .accessibilityIdentifier("chat.timeline.automation-group")
                }
            case .section(_, let date, let status, let runs):
                let state = ConversationAutomationRow.status(status, words: words)
                let count = runs > 1 ? words.text("\(runs) 次运行", "\(runs) runs") : nil
                let time = date.map { $0.formatted(.dateTime.hour().minute().locale(locale)) }
                ConversationDisclosureButton(expanded: row.expanded, action: toggle) {
                    HStack(spacing: 8) {
                        let layout = dynamicType.isAccessibilitySize
                            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 3))
                            : AnyLayout(HStackLayout(spacing: 6))
                        layout {
                            Text(verbatim: title)
                                .lineLimit(dynamicType.isAccessibilitySize ? nil : 1)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            ViewThatFits(in: .horizontal) {
                                if let time, width >= 260 || dynamicType.isAccessibilitySize {
                                    Text(verbatim: [count, time, state].compactMap { $0 }.joined(separator: " · "))
                                        .fixedSize()
                                }
                                Text(verbatim: state).fixedSize(horizontal: false, vertical: true)
                            }
                            .foregroundStyle(status == "failed" ? Color.red : Color.secondary)
                            .layoutPriority(1)
                        }
                        chevron
                    }
                    .padding(.leading, 20).padding(.trailing, 10)
                    .frame(maxWidth: .infinity, minHeight: minimumHeight, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .accessibilityLabel(Text(verbatim: [title, count, time, state].compactMap { $0 }.joined(separator: ", ")))
                .accessibilityIdentifier("chat.timeline.automation-item")
            case .more:
                Button(action: toggle) {
                    Text(verbatim: title).padding(.leading, 20).frame(minHeight: minimumHeight)
                }
                .buttonStyle(.corptieRow)
                .accessibilityIdentifier("chat.timeline.automation-more")
            case .record:
                EmptyView() // Original records use the existing receipt card.
            }
        }
        .font(.system(size: fontSize, weight: .medium)).monospacedDigit()
        .frame(width: width, alignment: .leading)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var chevron: some View {
        Image(systemName: row.expanded ? "chevron.down" : "chevron.right")
            .foregroundStyle(.secondary)
            .accessibilityHidden(true)
    }
}
