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
                    }.buttonStyle(.plain).accessibilityLabel(refreshTitle)
                }
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 2) { models }
                }
                options
            }.padding(10).frame(maxWidth: .infinity)
        }
    }
}
