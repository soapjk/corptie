import CorptieClientCore
import SwiftUI

/// Summary and item controls are separate native timeline rows. The host owns
/// disclosure so recycled cells and offscreen measurements see identical state.
public struct ConversationAutomationDisclosure: View {
    private let row: ConversationAutomationRow
    private let laneWidth: CGFloat
    private let compact: Bool
    private let toggle: () -> Void
    @Environment(\.locale) private var locale
    @Environment(\.dynamicTypeSize) private var dynamicType
    @ScaledMetric(relativeTo: .caption) private var fontSize: CGFloat = 12
    @ScaledMetric(relativeTo: .body) private var itemSize: CGFloat = 14

    public init(row: ConversationAutomationRow, laneWidth: CGFloat, compact: Bool = false,
                toggle: @escaping () -> Void) {
        self.row = row
        self.laneWidth = laneWidth
        self.compact = compact
        self.toggle = toggle
    }

    private var minimumHeight: CGFloat {
        #if os(iOS)
        44
        #else
        compact ? 44 : 26
        #endif
    }

    public var body: some View {
        let words = ConversationEventText(languageCode: locale.identifier)
        let width = min(max(1, laneWidth), ConversationAutomationReceiptCard.maximumWidth)
        Group {
            switch row.content {
            case .group:
                let control = ConversationDisclosureButton(expanded: row.expanded, action: toggle) {
                    VStack(alignment: .leading, spacing: 4) {
                        if compact {
                            let heading = row.heading(words)
                            CompactDisclosureHeader(icon: "square.stack", title: heading.title,
                                                    detail: heading.detail, expanded: row.expanded)
                        } else {
                            HStack(spacing: 8) {
                                Image(systemName: "square.stack").foregroundStyle(.secondary).accessibilityHidden(true)
                                Text(verbatim: row.label(words)).fixedSize(horizontal: false, vertical: true)
                                chevron
                            }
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
                    .padding(.horizontal, compact ? 0 : 10).padding(.vertical, compact ? 0 : 4)
                    .frame(maxWidth: .infinity, minHeight: minimumHeight, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .accessibilityIdentifier("chat.timeline.automation-group")
                if compact {
                    control
                } else {
                    ProcessCardLayout(expanded: row.expanded || !row.alerts.isEmpty, laneWidth: width) {
                        control.modifier(ConversationContentSurface(cornerRadius: 10, tint: .secondary, tintOpacity: 0.06,
                                                                    role: .process, allowsMaterial: false))
                    }
                }
            case .section(_, let date, let status, let runs):
                let title = row.label(words)
                let state = ConversationAutomationRow.status(status, words: words)
                let count = runs > 1 ? words.text("\(runs) 次运行", "\(runs) runs") : nil
                let time = date.map { $0.formatted(.dateTime.hour().minute().locale(locale)) }
                let metadata = [count, time, state].compactMap { $0 }.joined(separator: " · ")
                ConversationDisclosureButton(expanded: row.expanded, action: toggle) {
                    HStack(spacing: 8) {
                        let stacked = compact || dynamicType.isAccessibilitySize
                        let layout = stacked
                            ? AnyLayout(VStackLayout(alignment: .leading, spacing: compact ? 2 : 3))
                            : AnyLayout(HStackLayout(spacing: 6))
                        layout {
                            Text(verbatim: title)
                                .font(compact ? .system(size: itemSize) : .system(size: fontSize, weight: .medium).monospacedDigit())
                                .lineLimit(stacked ? nil : 1)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            Group {
                                if compact {
                                    Text(verbatim: metadata).font(.system(size: fontSize).monospacedDigit())
                                } else {
                                    ViewThatFits(in: .horizontal) {
                                        if time != nil, width >= 260 || dynamicType.isAccessibilitySize {
                                            Text(verbatim: metadata).fixedSize()
                                        }
                                        Text(verbatim: state).fixedSize(horizontal: false, vertical: true)
                                    }
                                }
                            }
                            .foregroundStyle(status == "failed" ? Color.red : Color.secondary)
                            .layoutPriority(1)
                        }
                        chevron
                    }
                    .multilineTextAlignment(.leading)
                    .padding(.leading, compact ? ProcessTimelineGuide.indent : 20)
                    .padding(.trailing, compact ? 0 : 10)
                    .padding(.vertical, compact ? 4 : 0)
                    .frame(maxWidth: .infinity, minHeight: minimumHeight, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .accessibilityLabel(Text(verbatim: [title, count, time, state].compactMap { $0 }.joined(separator: ", ")))
                .accessibilityIdentifier("chat.timeline.automation-item")
            case .more:
                Button(action: toggle) {
                    Text(verbatim: row.label(words)).padding(.leading, compact ? ProcessTimelineGuide.indent : 20)
                        .frame(minHeight: minimumHeight)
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
