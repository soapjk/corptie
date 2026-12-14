import SwiftUI

public struct ConversationModelPicker<Providers: View, Models: View, Options: View>: View {
    @Binding var search: String
    let searchTitle: String
    let refreshTitle: String
    let refresh: () -> Void
    let providers: Providers
    let models: Models
    let options: Options

    public init(search: Binding<String>, searchTitle: String, refreshTitle: String, refresh: @escaping () -> Void,
                @ViewBuilder providers: () -> Providers, @ViewBuilder models: () -> Models,
                @ViewBuilder options: () -> Options) {
        _search = search
        self.searchTitle = searchTitle
        self.refreshTitle = refreshTitle
        self.refresh = refresh
        self.providers = providers()
        self.models = models()
        self.options = options()
    }

    public var body: some View {
        HStack(alignment: .top, spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 3) { providers }.padding(6)
            }.frame(width: 122)
            Divider()
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    TextField(searchTitle, text: $search)
                    Button(action: refresh) {
                        Image(systemName: "arrow.clockwise").frame(width: 22, height: 22)
                    }.buttonStyle(.corptieInline).accessibilityLabel(refreshTitle)
                }
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 2) { models }
                }
                options
            }.padding(10).frame(maxWidth: .infinity)
        }
    }
}

public struct ConversationModelRow: View {
    let title: String
    let selected: Bool
    let action: () -> Void

    public init(_ title: String, selected: Bool, action: @escaping () -> Void) {
        self.title = title
        self.selected = selected
        self.action = action
    }

    public var body: some View {
        Button(action: action) {
            HStack {
                Text(title).lineLimit(2)
                Spacer()
                if selected { Image(systemName: "checkmark") }
            }
            .padding(5)
        }
        .buttonStyle(.corptieRow(selected: selected))
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}
