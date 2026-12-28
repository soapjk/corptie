import SwiftUI
import CorptieClientCore

public enum ConversationInputAnswerPresentation {
    public static func textAnswers(for question: ConversationUserInput.Question,
                                   submittedAnswers: [String: [String]]?) -> [String] {
        let declared = Set(question.options?.map(\.label) ?? [])
        return (submittedAnswers?[question.id] ?? []).filter { !declared.contains($0) }
    }
}

/// The same declarative form on macOS, iPhone and iPad.
public struct ConversationInputFields: View {
    @Environment(\.conversationStrings) private var strings
    @Environment(\.colorSchemeContrast) private var contrast
    let request: ConversationUserInput
    @Binding var selected: [String: Set<String>]
    @Binding var typed: [String: String]
    // Only active answers belong in the bindings read by validation and submission.
    @State private var inactiveDrafts: [String: String] = [:]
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
                VStack(alignment: .leading, spacing: 12) {
                    if request.questions.count > 1 && !question.header.isEmpty {
                        HStack(alignment: .firstTextBaseline) {
                            Text(question.header).font(.headline).textSelection(.enabled)
                            if question.options != nil {
                                Spacer(minLength: 4)
                                ConversationInputModeLabel(question: question)
                            }
                        }
                    }
                    HStack(alignment: .firstTextBaseline) {
                        Text(question.question).font(.body).fixedSize(horizontal: false, vertical: true)
                            .textSelection(.enabled)
                        if request.questions.count > 1 && question.header.isEmpty && question.options != nil {
                            Spacer(minLength: 4)
                            ConversationInputModeLabel(question: question)
                        }
                    }
                    if question.required == false {
                        Text("可选", bundle: .module).font(.caption).foregroundStyle(.secondary)
                            .textSelection(.enabled)
                    }
                    if let options = question.options, !options.isEmpty {
                        optionList(options, for: question)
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
                            answerEditor(for: question)
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .onChange(of: focusedQuestionID) { _, id in
            // Both the native editor and the surrounding target can begin editing a draft.
            guard let id, let draft = inactiveDrafts[id] else { return }
            inactiveDrafts[id] = nil
            selected[id] = []
            typed[id] = draft
        }
    }

    private var border: Color {
        Color.primary.opacity(contrast == .increased ? 0.42 : 0.14)
    }

    private func optionList(_ options: [ConversationUserInput.Option],
                            for question: ConversationUserInput.Question) -> some View {
        let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
        let choices = selected[question.id, default: []]
        return VStack(spacing: 0) {
            ForEach(options, id: \.label) { option in
                let checked = choices.contains(option.label)
                if option.label != options.first?.label {
                    Divider().padding(.leading, 40).padding(.trailing, 12)
                }
                if readOnly {
                    ConversationOptionLabel(label: option.label, description: option.description, selected: checked)
                        .background(Color.primary.opacity(checked ? 0.07 : 0))
                        .accessibilityElement(children: .combine)
                        .accessibilityValue(checked ? strings("已选择") : strings("未选择"))
                } else {
                    Button { toggle(option.label, for: question) } label: {
                        ConversationOptionLabel(label: option.label, description: option.description, selected: checked)
                    }
                    .buttonStyle(.corptieRow(selected: checked))
                    .accessibilityAddTraits(checked ? .isSelected : [])
                    .accessibilityValue(checked ? strings("已选择") : strings("未选择"))
                    .accessibilityIdentifier("user-input-option-\(question.id)-\(option.label)")
                }
            }
        }
        .clipShape(shape)
        .overlay { shape.strokeBorder(border).allowsHitTesting(false) }
    }

    private func toggle(_ label: String, for question: ConversationUserInput.Question) {
        let id = question.id
        var values = selected[id, default: []]
        if values.contains(label) {
            values.remove(label)
        } else if question.selectionMode == "single" {
            values = [label]
            if focusedQuestionID == id { focusedQuestionID = nil }
            if let draft = typed[id] {
                typed[id] = nil
                if !draft.isEmpty { inactiveDrafts[id] = draft }
            }
        } else {
            values.insert(label)
        }
        selected[id] = values
        onOptionSelected?(id, label)
    }

    private func answerEditor(for question: ConversationUserInput.Question) -> some View {
        let id = question.id
        let other = question.options != nil
        let focused = focusedQuestionID == id
        let inactive = inactiveDrafts[id] != nil
        let entered = !(typed[id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
        let draftLabel = strings("草稿，不会提交")
        #if os(iOS)
        let minimumHeight: CGFloat = other ? 88 : 44
        #else
        let minimumHeight: CGFloat = other ? 80 : 44
        #endif
        return VStack(alignment: .leading, spacing: 5) {
            if other {
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    Image(systemName: entered ? "checkmark.circle.fill" : "pencil.line")
                        .font(.system(size: 16))
                        .frame(width: 18)
                    Text(strings("其他答案")).fontWeight(.semibold)
                    if inactive {
                        Spacer(minLength: 0)
                        Text(draftLabel).font(.caption).foregroundStyle(.secondary)
                    }
                }
                .allowsHitTesting(false)
                .accessibilityHidden(true)
            }
            TextField(other ? strings("直接在这里输入…") : strings("输入答案"),
                      text: binding(question), axis: .vertical)
                .lineLimit(1...4)
                .textFieldStyle(.plain)
                .scrollContentBackground(.hidden)
                .focused($focusedQuestionID, equals: id)
                .foregroundStyle(inactive ? Color.secondary : Color.primary)
                .accessibilityLabel(other ? strings("其他答案") + " · " + question.question : question.question)
                .accessibilityHint(inactive ? draftLabel : "")
                .accessibilityIdentifier("user-input-text-\(id)")
                .padding(.leading, other ? 28 : 0)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, minHeight: minimumHeight, alignment: .leading)
        .background {
            // Keep the editor in front for native caret placement, drag selection and scrolling.
            Button { focusedQuestionID = id } label: {
                shape.fill(Color.primary.opacity(focused ? 0 : 0.045))
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .focusable(false)
            .accessibilityHidden(true)
        }
        .overlay {
            shape.strokeBorder(focused ? Color.primary.opacity(0.75) : border,
                               lineWidth: focused ? 1.5 : 1).allowsHitTesting(false)
        }
    }

    private func binding(_ question: ConversationUserInput.Question) -> Binding<String> {
        let id = question.id
        return Binding(get: { inactiveDrafts[id] ?? typed[id] ?? "" }, set: { value in
            if let draft = inactiveDrafts[id] {
                guard draft != value else { return }
                inactiveDrafts[id] = nil
            }
            typed[id] = value
            if question.selectionMode == "single", !value.isEmpty, selected[id] != [] {
                selected[id] = []
            }
        })
    }
}

struct ConversationOptionLabel: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let label: String
    let description: String
    let selected: Bool

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                .font(.system(size: 16))
                .frame(width: 18)
                .foregroundStyle(selected ? Color.primary : Color.secondary)
                #if os(macOS)
                .contentTransition(.opacity)
                .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: selected)
                #endif
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(label).fontWeight(selected ? .semibold : .regular)
                if !description.isEmpty {
                    Text(description).font(.caption).foregroundStyle(.secondary)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .contentShape(Rectangle())
    }
}
