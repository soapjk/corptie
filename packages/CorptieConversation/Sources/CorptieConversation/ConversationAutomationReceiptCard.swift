import CorptieClientCore
import SwiftUI

/// Shared across the native desktop timeline and both mobile layouts.
public struct ConversationAutomationReceiptCard: View {
    private let receipt: ConversationAutomationReceipt.Presentation

    public init(_ receipt: ConversationAutomationReceipt.Presentation) {
        self.receipt = receipt
    }

    public init(title: String, receipt: ConversationAutomationReceipt, languageCode: String,
                conditionInterval: Double? = nil, processInterval: Double? = nil) {
        self.init(receipt.presentation(title: title, words: ConversationEventText(languageCode: languageCode),
            conditionInterval: conditionInterval, processInterval: processInterval))
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Label {
                    Text(verbatim: receipt.title).font(.headline)
                } icon: {
                    Image(systemName: "clock.arrow.circlepath").foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
                Text(verbatim: receipt.status)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .layoutPriority(1)
            }
            .accessibilityElement(children: .combine)

            Grid(alignment: .leading, horizontalSpacing: 10, verticalSpacing: 4) {
                ForEach(receipt.fields, id: \.label) { field in
                    GridRow(alignment: .firstTextBaseline) {
                        Text(verbatim: field.label).foregroundStyle(.secondary)
                        Text(verbatim: field.value)
                    }
                }
            }
            .font(.caption)
            .fixedSize(horizontal: false, vertical: true)

            if receipt.error != nil || !receipt.messages.isEmpty {
                Divider()
                UserMessageContentLayout(maximumHeight: MessageCardMetrics.maximumUserCardHeight) {
                    ViewThatFits(in: .vertical) {
                        messages
                        ScrollView(.vertical) { messages }.scrollBounceBehavior(.basedOnSize)
                    }
                }
            }
        }
        .lineLimit(nil)
        .textSelection(.enabled)
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .modifier(ConversationContentSurface(cornerRadius: 14, tint: .secondary, tintOpacity: 0.045,
                                             isMessage: true, role: .interaction))
        .accessibilityElement(children: .contain)
    }

    private var messages: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let error = receipt.error {
                Text(verbatim: error).foregroundStyle(.red)
            }
            ForEach(receipt.messages.indices, id: \.self) { index in
                let message = receipt.messages[index]
                VStack(alignment: .leading, spacing: 3) {
                    Text(verbatim: message.label).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                    Text(verbatim: message.value)
                }
                .accessibilityElement(children: .combine)
            }
        }
        .font(.callout)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
