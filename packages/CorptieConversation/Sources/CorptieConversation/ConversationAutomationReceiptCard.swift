import CorptieClientCore
import SwiftUI

/// Shared across the native desktop timeline and both mobile layouts.
public struct ConversationAutomationReceiptCard: View {
    private let title: String
    private let receipt: ConversationAutomationReceipt
    private let words: ConversationEventText
    private let fields: [ConversationAutomationReceipt.Field]

    public init(title: String, receipt: ConversationAutomationReceipt, languageCode: String) {
        self.title = title
        self.receipt = receipt
        let words = ConversationEventText(languageCode: languageCode)
        self.words = words
        self.fields = receipt.fields(words)
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label {
                Text(verbatim: title).font(.headline)
            } icon: {
                Image(systemName: "clock.arrow.circlepath").foregroundStyle(.secondary)
            }
            Text(verbatim: receipt.statusLabel(words)).font(.subheadline.weight(.semibold))
            ForEach(fields, id: \.label) { field in
                LabeledContent(field.label, value: field.value).font(.caption)
            }
            if let run = receipt.execution {
                if let code = run.errorCode { Text(verbatim: code).foregroundStyle(.red) }
                if let error = run.errorMessage { literal(error).foregroundStyle(.red) }
                if let message = run.triggerMessage {
                    section(words.text("条件返回的触发消息", "Message returned by the condition"), message)
                }
                section(words.text("执行原始记录", "Execution record"), run.original)
            }
            if let message = receipt.plan.message {
                section(words.text("计划中的消息原文", "Scheduled message"), message)
            }
            section(words.text("计划原始参数", "Schedule parameters"), receipt.plan.original)
        }
        .lineLimit(nil)
        .textSelection(.enabled)
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .modifier(ConversationContentSurface(cornerRadius: 14, tint: .secondary, tintOpacity: 0.045,
                                             isMessage: true, role: .interaction))
        .overlay { RoundedRectangle(cornerRadius: 14).strokeBorder(Color.secondary.opacity(0.14)) }
        .accessibilityElement(children: .contain)
    }

    private func section(_ label: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Divider()
            Text(verbatim: label).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            literal(value)
        }
    }

    private func literal(_ value: String) -> some View {
        let text = Text(verbatim: value).font(.system(.caption, design: .monospaced))
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
        return UserMessageContentLayout(maximumHeight: MessageCardMetrics.maximumUserCardHeight) {
            ViewThatFits(in: .vertical) {
                text
                ScrollView(.vertical) { text }.scrollBounceBehavior(.basedOnSize)
            }
        }
    }
}
