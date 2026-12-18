import CorptieClientCore
import SwiftUI

/// Shared across the native desktop timeline and both mobile layouts.
public struct ConversationAutomationReceiptCard: View {
    public nonisolated static let maximumWidth: CGFloat = 420

    private let receipt: ConversationAutomationReceipt.Presentation
    private let messageExpanded: Binding<Bool>?
    @State private var localExpansion = false
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @ScaledMetric(relativeTo: .body) private var scale: CGFloat = 1

    public init(_ receipt: ConversationAutomationReceipt.Presentation, messageExpanded: Binding<Bool>? = nil) {
        self.receipt = receipt
        self.messageExpanded = messageExpanded
    }

    public init(title: String, receipt: ConversationAutomationReceipt, languageCode: String,
                conditionInterval: Double? = nil, processInterval: Double? = nil, messageExpanded: Binding<Bool>? = nil) {
        self.init(receipt.presentation(title: title, words: ConversationEventText(languageCode: languageCode),
            conditionInterval: conditionInterval, processInterval: processInterval), messageExpanded: messageExpanded)
    }

    private var expanded: Bool { messageExpanded?.wrappedValue ?? localExpansion }

    public var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            header
            if receipt.schedule != nil || receipt.summary.timeZone != nil {
                scheduleRow
            }
            if let expiry = receipt.summary.expiry {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    symbol("hourglass")
                    Text(verbatim: "\(expiry.label)  \(expiry.value)").monospacedDigit()
                }
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("automation-receipt.expiry")
            }
            if let action = receipt.summary.action {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    symbol("macwindow")
                    Text(verbatim: action.value)
                }
            }
            if expanded, let error = receipt.error {
                ReceiptLiteralText(value: error).foregroundStyle(.red)
            } else if let error = receipt.errorPreview {
                Text(verbatim: error).lineLimit(2).foregroundStyle(.red)
            }
            if receipt.hasDetails {
                disclosure
                if expanded { details }
            }
        }
        .font(.system(size: 12 * scale))
        .lineLimit(nil)
        .textSelection(.enabled)
        .padding(.horizontal, 12)
        .padding(.vertical, MessageCardMetrics.contentInset)
        .frame(maxWidth: .infinity, alignment: .leading)
        .modifier(ConversationContentSurface(cornerRadius: 12, tint: .secondary, tintOpacity: 0.045,
                                             isMessage: true, role: .interaction))
        .accessibilityElement(children: .contain)
    }

    private func symbol(_ name: String) -> some View {
        Image(systemName: name)
            .font(.system(size: 11 * scale))
            .foregroundStyle(.secondary)
            .frame(width: 15 * scale)
            .accessibilityHidden(true)
    }

    @ViewBuilder private var header: some View {
        if dynamicTypeSize.isAccessibilitySize {
            title
            status
        } else {
            ViewThatFits(in: .horizontal) {
                if let time = receipt.summary.eventTime, !expanded {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        title
                        Spacer(minLength: 0)
                        Text(verbatim: time.value)
                            .font(.system(size: 11 * scale)).monospacedDigit()
                            .foregroundStyle(.secondary)
                            .accessibilityLabel(Text(verbatim: "\(time.label) \(time.value)"))
                        status
                    }
                }
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    title
                    Spacer(minLength: 0)
                    status.layoutPriority(1)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var title: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            symbol("calendar")
            Text(verbatim: receipt.title)
                .font(.system(size: 14 * scale, weight: .semibold))
                .lineLimit(expanded || !receipt.hasDetails ? nil : 2)
                .accessibilityAddTraits(.isHeader)
        }
    }

    private var status: some View {
        HStack(spacing: 4) {
            Group {
                switch receipt.executionStatus {
                case nil, "completed": Image(systemName: "checkmark.circle.fill")
                case "failed": Image(systemName: "exclamationmark.circle.fill")
                case "queued": Image(systemName: "clock")
                case "retry_wait": Image(systemName: "arrow.clockwise")
                default: EmptyView()
                }
            }
            .accessibilityHidden(true)
            Text(verbatim: receipt.status)
        }
        .font(.system(size: 11.5 * scale, weight: .medium))
        .foregroundStyle(statusColor)
        .accessibilityElement(children: .combine)
    }

    private var statusColor: Color {
        switch receipt.executionStatus {
        case nil, "completed":
            scheme == .dark ? Color(red: 0.65, green: 0.83, blue: 0.77) : Color(red: 0.25, green: 0.42, blue: 0.36)
        case "failed": .red
        default: .secondary
        }
    }

    private var scheduleRow: some View {
        let layout = dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 8))
        return layout {
            if let schedule = receipt.schedule {
                let icon = switch schedule.kind {
                case .condition: "bolt.fill"
                case .time: "clock"
                case .interval: "repeat"
                }
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    symbol(icon)
                    let value = Text(verbatim: schedule.value)
                    if let note = schedule.note {
                        ViewThatFits(in: .horizontal) {
                            HStack(alignment: .firstTextBaseline, spacing: 5) {
                                value
                                Text(verbatim: "·  \(note)").foregroundStyle(.secondary)
                            }
                            VStack(alignment: .leading, spacing: 2) {
                                value
                                Text(verbatim: note).foregroundStyle(.secondary)
                            }
                        }
                    } else {
                        value
                    }
                }
                .monospacedDigit()
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(Text(verbatim: "\(schedule.label) \(schedule.description)"))
                .accessibilityIdentifier("automation-receipt.schedule")
            }
            if let zone = receipt.summary.timeZone {
                Text(verbatim: zone.value)
                    .font(.system(size: 10.5 * scale, weight: .medium)).monospacedDigit()
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 5).padding(.vertical, 2)
                    .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 4))
                    .accessibilityLabel(Text(verbatim: "\(zone.label) \(zone.value)"))
                    .accessibilityIdentifier("automation-receipt.time-zone")
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    private var disclosure: some View {
        Button {
            let binding = messageExpanded ?? $localExpansion
            binding.wrappedValue.toggle()
        } label: {
            HStack(spacing: 6) {
                if let message = receipt.messages.first {
                    symbol("text.bubble")
                    if expanded {
                        Text(verbatim: message.label)
                    } else {
                        let preview = message.preview
                        Text(verbatim: preview)
                            .lineLimit(1)
                            .accessibilityLabel(Text(verbatim: "\(message.label) \(preview)"))
                        if receipt.messages.count > 1 {
                            Text(verbatim: "+\(receipt.messages.count - 1)").monospacedDigit()
                        }
                    }
                    Spacer(minLength: 0)
                }
                Text("详情", bundle: .module).fontWeight(.medium).layoutPriority(1)
                Image(systemName: expanded ? "chevron.up" : "chevron.down")
                    .imageScale(.small).accessibilityHidden(true)
            }
            .foregroundStyle(.secondary)
            .font(.system(size: 11.5 * scale))
            #if os(iOS)
            .frame(minHeight: 44)
            #endif
        }
        .buttonStyle(.corptieRow)
        .textSelection(.disabled)
        .accessibilityIdentifier("chat.timeline.scheduled-trigger-toggle")
        .accessibilityValue(Text(expanded ? "已展开" : "已收起", bundle: .module))
    }

    @ViewBuilder private var details: some View {
        ForEach(receipt.messages.indices, id: \.self) { index in
            let message = receipt.messages[index]
            VStack(alignment: .leading, spacing: 0) {
                if index > 0 { Text(verbatim: message.label).foregroundStyle(.secondary) }
                ReceiptLiteralText(value: message.value)
            }
        }
        if !receipt.details.isEmpty { Divider() }
        ForEach(receipt.details.indices, id: \.self) { index in
            let field = receipt.details[index]
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(verbatim: field.label).foregroundStyle(.secondary)
                Text(verbatim: field.value).monospacedDigit()
            }
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityElement(children: .combine)
        }
    }
}

/// Only measure full literal text on disclosure, with the same ceiling as a user message.
private struct ReceiptLiteralText: View {
    let value: String

    var body: some View {
        let text = Text(verbatim: value)
            .font(.callout)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, 4)
            .textSelection(.enabled)
        UserMessageContentLayout(maximumHeight: MessageCardMetrics.maximumUserCardHeight) {
            ViewThatFits(in: .vertical) {
                text
                ScrollView(.vertical) { text }.scrollBounceBehavior(.basedOnSize)
            }
        }
    }
}
