import SwiftUI

/// Branch picker shared by worktree integration and project settings. The
/// caller supplies any session links, including what to do before navigation.
public struct WorktreeTargetPicker<Choice, Details: View>: View {
    let title: String
    let choices: [Choice]
    let id: KeyPath<Choice, String>
    let name: KeyPath<Choice, String>
    let selectedName: String?
    @Binding var selection: String
    let restriction: (Choice) -> String?
    let details: (Choice, @escaping () -> Void) -> Details
    let searchPrompt: String?
    @State private var expanded = false
    @State private var query = ""

    public init(title: String, choices: [Choice], id: KeyPath<Choice, String>, name: KeyPath<Choice, String>,
                selectedName: String? = nil, selection: Binding<String>, searchPrompt: String? = nil,
                restriction: @escaping (Choice) -> String? = { _ in nil },
                @ViewBuilder details: @escaping (Choice, @escaping () -> Void) -> Details) {
        self.title = title
        self.choices = choices
        self.id = id
        self.name = name
        self.selectedName = selectedName
        self.searchPrompt = searchPrompt
        _selection = selection
        self.restriction = restriction
        self.details = details
    }

    public var body: some View {
        HStack(alignment: .firstTextBaseline) {
            Text(title).foregroundStyle(.secondary)
            Button { query = ""; expanded.toggle() } label: {
                Label(selectedName ?? (selection.isEmpty ? "—" : selection), systemImage: "chevron.up.chevron.down")
                    .lineLimit(1).truncationMode(.middle)
                    #if os(iOS)
                    .frame(minHeight: 38)
                    #endif
            }
            #if os(iOS)
            .buttonStyle(.corptieAttribute)
            #else
            .buttonStyle(.corptieInline)
            #endif
            .accessibilityLabel(title)
            .accessibilityValue(selectedName ?? selection)
            .disabled(choices.isEmpty)
            .conversationCard(isPresented: $expanded) {
                let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
                let visible = term.isEmpty ? choices : choices.filter { $0[keyPath: name].localizedStandardContains(term) }
                VStack(spacing: 0) {
                    if let searchPrompt, choices.count > 6 {
                        PhoneSearchField(prompt: searchPrompt, query: $query, identifier: "worktree.target.search")
                            .textFieldStyle(.plain).autocorrectionDisabled()
                        Divider()
                    }
                    List(visible, id: id) { choice in
                        let reason = restriction(choice)
                        VStack(alignment: .leading, spacing: 2) {
                            Button {
                                selection = choice[keyPath: id]
                                expanded = false
                            } label: {
                                HStack {
                                    Text(verbatim: choice[keyPath: name]).fixedSize(horizontal: false, vertical: true)
                                    Spacer()
                                    if selection == choice[keyPath: id] { Image(systemName: "checkmark") }
                                }
                                #if os(iOS)
                                .frame(minHeight: 44)
                                #endif
                            }
                            .buttonStyle(.corptieRow)
                            .disabled(reason != nil)
                            if let reason { Text(reason).font(.caption).foregroundStyle(.secondary) }
                            details(choice) { expanded = false }
                        }
                    }
                    #if os(iOS)
                    .listStyle(.plain)
                    #endif
                    .overlay {
                        if visible.isEmpty { Image(systemName: "magnifyingglass").foregroundStyle(.secondary) }
                    }
                }
                #if os(macOS)
                .frame(width: 340, height: 240)
                #else
                .frame(maxWidth: 420, maxHeight: 440)
                #endif
            }
        }
    }
}

extension WorktreeTargetPicker where Details == EmptyView {
    init(title: String, choices: [Choice], id: KeyPath<Choice, String>, selection: Binding<String>,
         restriction: @escaping (Choice) -> String? = { _ in nil }) {
        self.init(title: title, choices: choices, id: id, name: id, selection: selection,
                  restriction: restriction) { _, _ in EmptyView() }
    }
}
