import SwiftUI

/// The macOS pop-up button ignores SwiftUI's ButtonStyle. Give the menu a
/// SwiftUI trigger, and leave every option and selection change to Picker.
/// The trigger uses the original tagged view, including its localization.
public struct CorptiePicker<Selection: Hashable, Options: View>: View {
    private let title: Text
    private let selection: Binding<Selection>
    private let options: Options

    public init(_ title: LocalizedStringKey, selection: Binding<Selection>,
                @ViewBuilder content: () -> Options) {
        self.title = Text(title)
        self.selection = selection
        self.options = content()
    }

    public init<S: StringProtocol>(_ title: S, selection: Binding<Selection>,
                                   @ViewBuilder content: () -> Options) {
        self.title = Text(title)
        self.selection = selection
        self.options = content()
    }

    private var picker: some View {
        Picker(selection: selection) { options } label: { title }
    }

    public var body: some View {
        if #available(macOS 15, iOS 18, *) {
            LabeledContent {
                Menu {
                    picker.pickerStyle(.inline).labelsHidden()
                } label: {
                    Group(subviews: options) { choices in
                        let value = selection.wrappedValue
                        if let current = choices.first(where: { $0.containerValues.hasTag(value) }) {
                            current
                        } else {
                            Text(verbatim: "—")
                        }
                    }
                }
                .corptieMenuStyle()
            } label: { title }
        } else {
            // Earlier systems do not expose tags. Never reconstruct options
            // or read private SwiftUI storage to obtain a selected title.
            picker.pickerStyle(.menu)
                .tint(.primary)
                .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 5))
        }
    }
}
