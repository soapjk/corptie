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
    @State private var expanded = false

    public init(title: String, choices: [Choice], id: KeyPath<Choice, String>, name: KeyPath<Choice, String>,
                selectedName: String? = nil, selection: Binding<String>, restriction: @escaping (Choice) -> String? = { _ in nil },
                @ViewBuilder details: @escaping (Choice, @escaping () -> Void) -> Details) {
        self.title = title
        self.choices = choices
        self.id = id
        self.name = name
        self.selectedName = selectedName
        _selection = selection
        self.restriction = restriction
        self.details = details
    }

    public var body: some View {
        HStack(alignment: .firstTextBaseline) {
            Text(title).foregroundStyle(.secondary)
            Button { expanded.toggle() } label: {
                Label(selectedName ?? (selection.isEmpty ? "—" : selection), systemImage: "chevron.up.chevron.down")
                    .lineLimit(1).truncationMode(.middle)
            }
            .buttonStyle(.corptieInline)
            .accessibilityLabel(title)
            .accessibilityValue(selectedName ?? selection)
            .disabled(choices.isEmpty)
            .conversationCard(isPresented: $expanded) {
                List(choices, id: id) { choice in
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
                            }.contentShape(Rectangle())
                        }
                        .buttonStyle(.corptieInline)
                        .disabled(reason != nil)
                        if let reason { Text(reason).font(.caption).foregroundStyle(.secondary) }
                        details(choice) { expanded = false }
                    }
                }
                #if os(macOS)
                .frame(width: 340, height: 240)
                #else
                .listStyle(.plain)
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
