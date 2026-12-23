import SwiftUI
import CorptieClientCore

/// Keep Provider option identifiers intact, including when labels coincide.
public struct ConversationInlineApproval: View {
    @Environment(\.conversationStrings) private var strings
    @Environment(\.colorSchemeContrast) private var contrast
    private let title: String
    private let text: String
    private let status: String?
    private let options: [ClientApprovalOption]
    private let respond: (String) async throws -> Void
    @State private var submitting = false
    @State private var submittedID: String?
    @State private var errorText: String?
    @State private var closed = false

    public init(title: String, text: String, status: String?, options: [ClientApprovalOption],
                respond: @escaping (String) async throws -> Void) {
        self.title = title
        self.text = text
        self.status = status
        self.options = options
        self.respond = respond
    }

    private var pending: Bool { status == "pending" && submittedID == nil && !closed }

    public var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label(title.isEmpty ? strings("需要你的选择") : title, systemImage: "checkmark.shield")
                .font(.title3.weight(.semibold))
                .accessibilityAddTraits(.isHeader)
            if !text.isEmpty, text != title {
                Text(verbatim: text).textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if !options.isEmpty {
                let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
                VStack(spacing: 0) {
                    ForEach(options) { option in
                        let selected = option.selected == true || submittedID == option.id
                        if option.id != options.first?.id {
                            Divider().padding(.leading, 40).padding(.trailing, 12)
                        }
                        let label = ConversationOptionLabel(label: option.label, description: "", selected: selected)
                        if pending {
                            Button { Task { await submit(option.id) } } label: { label }
                                .buttonStyle(.corptieRow(selected: selected))
                                .disabled(submitting)
                                .accessibilityIdentifier("approval-option-\(option.id)")
                        } else {
                            label.accessibilityElement(children: .combine)
                                .accessibilityAddTraits(selected ? .isSelected : [])
                        }
                    }
                }
                .clipShape(shape)
                .overlay { shape.strokeBorder(Color.primary.opacity(contrast == .increased ? 0.42 : 0.14)).allowsHitTesting(false) }
            }
            if submitting || status == "dispatching" {
                ProgressView(strings("正在提交…")).controlSize(.small)
            } else if let errorText, status == "pending" {
                Text(errorText).font(.caption).foregroundStyle(.red).textSelection(.enabled)
            } else if !pending || options.isEmpty {
                Text(strings(statusText)).font(.caption).foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("conversation-approval")
    }

    private var statusText: String {
        switch status {
        case "pending": return submittedID == nil ? "暂无可用选项" : "已提交，等待会话更新"
        case "submitted": return "已提交，等待会话更新"
        case "awaiting_confirmation": return "提交结果待同步，请勿重复提交"
        case "expired": return "此请求已失效"
        case "cancelled": return "已取消请求"
        default: return "已处理"
        }
    }

    private func submit(_ id: String) async {
        guard pending, !submitting else { return }
        submitting = true
        errorText = nil
        defer { submitting = false }
        do {
            try await respond(id)
            submittedID = id
        } catch {
            switch (error as? ClientServiceFailure)?.code {
            case "APPROVAL_NOT_PENDING", "INVALID_APPROVAL_OPTION":
                closed = true
                errorText = strings("此请求已失效，请查看最新请求。")
            case "APPROVAL_IN_PROGRESS", "APPROVAL_OUTCOME_UNCERTAIN":
                closed = true
                errorText = strings("提交结果待同步，请勿重复提交")
            default:
                errorText = error.localizedDescription
            }
        }
    }
}
