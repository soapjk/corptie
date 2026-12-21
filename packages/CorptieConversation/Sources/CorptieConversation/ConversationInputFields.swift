import SwiftUI
import CorptieClientCore

public enum ConversationInputAnswerPresentation {
    public static func textAnswers(for question: ConversationUserInput.Question,
                                   submittedAnswers: [String: [String]]?) -> [String] {
        let declared = Set(question.options?.map(\.label) ?? [])
        return (submittedAnswers?[question.id] ?? []).filter { !declared.contains($0) }
    }
}

/// The same declarative form on macOS and iPadOS. No Provider-specific UI.
public struct ConversationInputFields: View {
    @Environment(\.conversationStrings) private var strings
    let request: ConversationUserInput
    @Binding var selected: [String: Set<String>]
    @Binding var typed: [String: String]
    @FocusState private var focusedQuestionID: String?
    let readOnly: Bool
    let showsSubmittedText: Bool
    let submittedAnswers: [String: [String]]?
    let onOptionSelected: ((String, String) -> Void)?

    public init(request: ConversationUserInput, selected: Binding<[String: Set<String>]>,
                typed: Binding<[String: String]>, readOnly: Bool = false,
                showsSubmittedText: Bool = true,
                submittedAnswers: [String: [String]]? = nil,
                onOptionSelected: ((String, String) -> Void)? = nil) {
        self.request = request
        _selected = selected
        _typed = typed
        self.readOnly = readOnly
        self.showsSubmittedText = showsSubmittedText
        self.submittedAnswers = submittedAnswers
        self.onOptionSelected = onOptionSelected
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            if let value = request.url, let url = URL(string: value),
               ["https", "http"].contains(url.scheme?.lowercased() ?? "") {
                Link(strings.format("打开网页 · %@", url.host ?? strings("外部网站")), destination: url)
            }
            ForEach(request.questions) { question in
                VStack(alignment: .leading, spacing: 8) {
                    if !question.header.isEmpty {
                        Text(question.header).font(.caption).foregroundStyle(.secondary)
                            .textSelection(.enabled)
                    }
                    Text(question.question).font(.body).fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                    if question.required == false {
                        Text("可选", bundle: .module).font(.caption).foregroundStyle(.secondary)
                            .textSelection(.enabled)
                    }
                    if let options = question.options {
                        ForEach(options, id: \.label) { option in
                            if readOnly {
                                optionContent(option, question: question)
                                    .accessibilityElement(children: .combine)
                                    .accessibilityValue(isSelected(option.label, question: question) ? strings("已选择") : strings("未选择"))
                            } else {
                                Button {
                                    var values = selected[question.id, default: []]
                                    if values.contains(option.label) { values.remove(option.label) }
                                    else if question.selectionMode == "single" { values = [option.label] }
                                    else { values.insert(option.label) }
                                    selected[question.id] = values
                                    if question.selectionMode == "single" { typed[question.id] = "" }
                                    onOptionSelected?(question.id, option.label)
                                } label: {
                                    optionContent(option, question: question)
                                }
                                .buttonStyle(.corptieContainer)
                                .accessibilityAddTraits(isSelected(option.label, question: question) ? .isSelected : [])
                                .accessibilityValue(isSelected(option.label, question: question) ? strings("已选择") : strings("未选择"))
                                .accessibilityIdentifier("user-input-option-\(question.id)-\(option.label)")
                            }
                        }
                    }
                    if question.options == nil || question.isOther {
                        if readOnly {
                            if showsSubmittedText {
                                let entered = ConversationInputAnswerPresentation.textAnswers(
                                    for: question, submittedAnswers: submittedAnswers)
                                if entered.isEmpty {
                                    Text(submittedAnswers == nil ? strings("旧记录未保留文本答案") : strings("未填写其他答案"))
                                        .font(.caption).foregroundStyle(.secondary)
                                        .textSelection(.enabled)
                                } else {
                                    ForEach(Array(entered.enumerated()), id: \.offset) { entry in
                                        Text(entry.element).font(.callout)
                                            .fixedSize(horizontal: false, vertical: true)
                                            .textSelection(.enabled)
                                    }
                                }
                            }
                        } else {
                            TextField(question.options == nil ? strings("输入答案") : strings("其他答案"), text: binding(question), axis: .vertical)
                                .lineLimit(1...4)
                                .focused($focusedQuestionID, equals: question.id)
                                .textFieldStyle(.plain)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 8)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                #if os(iOS)
                                .frame(minHeight: 44)
                                #endif
                                .background {
                                    // Leave caret placement and text selection to the editor above this target.
                                    Button { focusedQuestionID = question.id } label: {
                                        Color.clear.contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                    .focusable(false)
                                    .accessibilityHidden(true)
                                    .corptieFieldBackground()
                                }
                                .accessibilityLabel(question.question)
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    private func isSelected(_ label: String, question: ConversationUserInput.Question) -> Bool {
        selected[question.id, default: []].contains(label)
    }

    private func optionContent(_ option: ConversationUserInput.Option,
                               question: ConversationUserInput.Question) -> some View {
        let selected = isSelected(option.label, question: question)
        return HStack(alignment: .top, spacing: 8) {
            Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                .foregroundStyle(selected ? Color.accentColor : Color.secondary)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(option.label).fontWeight(selected ? .semibold : .regular)
                if !option.description.isEmpty {
                    Text(option.description).font(.caption).foregroundStyle(.secondary)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(selected ? Color.accentColor.opacity(0.16) : Color.primary.opacity(0.055),
                    in: RoundedRectangle(cornerRadius: 9))
        .contentShape(RoundedRectangle(cornerRadius: 9))
    }

    private func binding(_ question: ConversationUserInput.Question) -> Binding<String> {
        Binding(get: { typed[question.id] ?? "" }, set: {
            typed[question.id] = $0
            if question.selectionMode == "single" && !$0.isEmpty { selected[question.id] = [] }
        })
    }
}
