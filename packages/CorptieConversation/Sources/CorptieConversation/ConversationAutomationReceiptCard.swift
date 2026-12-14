import CorptieClientCore
import SwiftUI

/// Shared across the native desktop timeline and both mobile layouts.
public struct ConversationAutomationReceiptCard: View {
    private let receipt: ConversationAutomationReceipt.Presentation
    private let messageExpanded: Binding<Bool>?
    @Environment(\.colorScheme) private var scheme
    @ScaledMetric(relativeTo: .body) private var scale: CGFloat = 1

    public init(_ receipt: ConversationAutomationReceipt.Presentation, messageExpanded: Binding<Bool>? = nil) {
        self.receipt = receipt
        self.messageExpanded = messageExpanded
    }

    public init(title: String, receipt: ConversationAutomationReceipt, languageCode: String,
                conditionInterval: Double? = nil, processInterval: Double? = nil) {
        self.init(receipt.presentation(title: title, words: ConversationEventText(languageCode: languageCode),
            conditionInterval: conditionInterval, processInterval: processInterval))
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            header
            if let schedule = receipt.schedule {
                ViewThatFits(in: .horizontal) {
                    scheduleRow(schedule, compact: false)
                    scheduleRow(schedule, compact: true)
                    VStack(alignment: .leading, spacing: 3) {
                        badge(schedule, compact: false)
                        scheduleValue(schedule, compact: false)
                        if let note = schedule.note { Text(verbatim: note).foregroundStyle(.secondary) }
                    }
                }
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("automation-receipt.schedule")
            }
            ViewThatFits(in: .horizontal) {
                metadata(columns: 3, stacked: false)
                metadata(columns: 3, stacked: true)
                metadata(columns: 2, stacked: true)
            }
            if let error = receipt.error {
                ReceiptLiteralText(value: error).foregroundStyle(.red)
            }
            ForEach(receipt.messages.indices, id: \.self) { index in
                let message = receipt.messages[index]
                ReceiptMessageRow(message: message, expansion: index == 0 ? messageExpanded : nil)
            }
        }
        .font(.system(size: 11.5 * scale))
        .lineLimit(nil)
        .textSelection(.enabled)
        .padding(.horizontal, 15)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .modifier(ConversationContentSurface(cornerRadius: 15, tint: .secondary, tintOpacity: 0.045,
                                             isMessage: true, role: .interaction))
        .accessibilityElement(children: .contain)
    }

    private var header: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Label {
                Text(verbatim: receipt.title)
            } icon: {
                Image(systemName: "calendar")
            }
            .font(.system(size: 17 * scale, weight: .bold))
            .accessibilityAddTraits(.isHeader)
            Spacer(minLength: 0)
            HStack(spacing: 4) {
                switch receipt.executionStatus {
                case nil, "completed": Image(systemName: "checkmark.circle.fill")
                case "failed": Image(systemName: "exclamationmark.circle.fill")
                default: EmptyView()
                }
                Text(verbatim: receipt.status)
            }
            .font(.system(size: 12 * scale, weight: .semibold))
            .foregroundStyle(statusColor)
            .layoutPriority(1)
            .accessibilityElement(children: .combine)
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    private var statusColor: Color {
        switch receipt.executionStatus {
        case nil, "completed":
            scheme == .dark ? Color(red: 0.65, green: 0.83, blue: 0.77) : Color(red: 0.25, green: 0.42, blue: 0.36)
        case "failed": .red
        default: .secondary
        }
    }

    private func badge(_ schedule: ConversationAutomationReceipt.Schedule, compact: Bool) -> some View {
        let symbol = switch schedule.kind {
        case .condition: "bolt.fill"
        case .time: "clock"
        case .interval: "repeat"
        }
        return HStack(spacing: 3) {
            Image(systemName: symbol).accessibilityHidden(true)
            Text(verbatim: schedule.label)
        }
        .font(.system(size: (compact ? 10.5 : 11.5) * scale, weight: .semibold))
        .foregroundStyle(scheme == .dark ? Color(red: 0.65, green: 0.81, blue: 0.97)
                                         : Color(red: 0.20, green: 0.37, blue: 0.56))
        .padding(.horizontal, 5)
        .padding(.vertical, 3)
        .background(.blue.opacity(scheme == .dark ? 0.17 : 0.085), in: RoundedRectangle(cornerRadius: 6))
    }

    private func scheduleValue(_ schedule: ConversationAutomationReceipt.Schedule, compact: Bool) -> some View {
        Text(verbatim: schedule.value)
            .font(.system(size: (compact ? 13 : 14.5) * scale, weight: .medium))
            .foregroundStyle(scheme == .dark ? Color(red: 0.82, green: 0.90, blue: 0.96)
                                             : Color(red: 0.16, green: 0.28, blue: 0.38))
    }

    private func scheduleRow(_ schedule: ConversationAutomationReceipt.Schedule, compact: Bool) -> some View {
        HStack(spacing: compact ? 5 : 9) {
            badge(schedule, compact: compact)
            scheduleValue(schedule, compact: compact)
            if let note = schedule.note {
                Spacer(minLength: 0)
                Text(verbatim: note)
                    .font(.system(size: (compact ? 10.5 : 11.5) * scale))
                    .foregroundStyle(.secondary)
            }
        }
    }

    private func metadata(columns: Int, stacked: Bool) -> some View {
        let fields = receipt.metadata
        let layout = stacked ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
                             : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 7))
        return Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 5) {
            ForEach(0..<((fields.count + columns - 1) / columns), id: \.self) { row in
                GridRow(alignment: .top) {
                    ForEach(0..<columns, id: \.self) { column in
                        let index = row * columns + column
                        if index < fields.count {
                            let field = fields[index]
                            if column > 0 { Spacer(minLength: stacked ? 7 : 12) }
                            layout {
                                Text(verbatim: field.label).foregroundStyle(.secondary)
                                Text(verbatim: field.value)
                                    .fontWeight(field.secondary ? .regular : .medium)
                                    .foregroundStyle(field.secondary ? Color.secondary : Color.primary)
                                    .monospacedDigit()
                            }
                            .accessibilityElement(children: .combine)
                        }
                    }
                }
            }
        }
        .font(.system(size: (stacked ? 11 : 11.5) * scale))
        .fixedSize(horizontal: false, vertical: true)
    }
}

private struct ReceiptMessageRow: View {
    let message: ConversationAutomationReceipt.Field
    let expansion: Binding<Bool>?
    @State private var localExpansion = false

    var body: some View {
        let expanded = expansion ?? $localExpansion
        VStack(alignment: .leading, spacing: 0) {
            Button {
                expanded.wrappedValue.toggle()
            } label: {
                HStack(spacing: 8) {
                    Text(verbatim: message.label).lineLimit(expanded.wrappedValue ? nil : 1).layoutPriority(1)
                    if !expanded.wrappedValue {
                        Text(verbatim: message.preview).lineLimit(1)
                    }
                    Spacer(minLength: 0)
                    Image(systemName: expanded.wrappedValue ? "chevron.up" : "chevron.down")
                        .accessibilityHidden(true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                #if os(iOS)
                .frame(minHeight: 44)
                #endif
                .contentShape(Rectangle())
            }
            .buttonStyle(ReceiptDisclosureStyle())
            .textSelection(.disabled)
            .focusEffectDisabled()
            .accessibilityIdentifier("chat.timeline.scheduled-trigger-toggle")
            .accessibilityValue(Text(expanded.wrappedValue ? "已展开" : "已收起", bundle: .module))
            if expanded.wrappedValue {
                ReceiptLiteralText(value: message.value)
            }
        }
    }
}

private struct ReceiptDisclosureStyle: ButtonStyle {
    @Environment(\.isFocused) private var focused

    func makeBody(configuration: Configuration) -> some View {
        let highlighted = focused || configuration.isPressed
        configuration.label
            .foregroundStyle(highlighted ? Color.primary : Color.secondary)
            .background(highlighted ? Color.primary.opacity(0.10) : .clear, in: RoundedRectangle(cornerRadius: 5))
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
