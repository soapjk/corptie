import SwiftUI
import CorptieClientCore

#if os(macOS)
private let modelControlHeight: CGFloat = 26
#else
private let modelControlHeight: CGFloat = 44
#endif

/// The control reflects the confirmed selection. The caller owns submission
/// and the busy state, just as for model and reasoning changes.
public struct ConversationFastModeToggle: View {
    @Environment(\.colorScheme) private var scheme
    let mode: ComposerServiceTier
    let hint: String
    let select: (String) -> Void

    public init(mode: ComposerServiceTier, hint: String, select: @escaping (String) -> Void) {
        self.mode = mode
        self.hint = hint
        self.select = select
    }

    public var body: some View {
        Toggle(isOn: Binding(get: { mode.isOn }, set: { enabled in
            if let tier = mode.selection(enabled: enabled) { select(tier) }
        })) {
            Image(systemName: mode.isOn ? "bolt.fill" : "bolt")
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(mode.isOn ? (scheme == .dark ? Color.yellow : Color.orange) : Color.secondary)
                .frame(width: modelControlHeight, height: modelControlHeight)
                .contentShape(Rectangle())
        }
        .toggleStyle(.button)
        .buttonStyle(.corptieInline)
        .disabled(!mode.available)
        .help("Fast · " + hint)
        .accessibilityLabel("Fast")
        .accessibilityHint(hint)
        .accessibilityIdentifier("composer-fast-mode")
    }
}

struct ReasoningSliderSteps: Equatable {
    let values: [String?]
    let selected: Int

    init(levels: [String], current: String?, allowsDefault: Bool) {
        let current = current?.isEmpty == true ? nil : current
        var steps: [String?] = levels.map { $0 }
        // A draft can return to the provider default. A session with a stale
        // selection needs a starting position from which even step one is reachable.
        if allowsDefault { steps.insert(nil, at: 0) }
        if let index = steps.firstIndex(of: current) {
            selected = index
        } else {
            steps.insert(current, at: 0)
            selected = 0
        }
        values = steps
    }
}

/// Only a completed drag goes to the provider. Keyboard and accessibility
/// adjustments can arrive without an editing session.
struct ReasoningSliderEdit {
    private var origin: ReasoningSliderSteps?
    private var position: Int?

    func displayed(in steps: ReasoningSliderSteps) -> Int {
        origin == steps ? position ?? steps.selected : steps.selected
    }

    mutating func begin(_ steps: ReasoningSliderSteps) {
        origin = steps
        position = steps.selected
    }

    mutating func move(to index: Int, in steps: ReasoningSliderSteps) -> Int? {
        guard steps.values.indices.contains(index) else { return nil }
        guard origin != nil else { return index == steps.selected ? nil : index }
        guard origin == steps else { return nil }
        position = index
        return nil
    }

    mutating func end(_ steps: ReasoningSliderSteps) -> Int? {
        defer { self = Self() }
        guard origin == steps, position != steps.selected else { return nil }
        return position
    }
}

public struct ConversationReasoningSlider: View {
    private let title: String
    private let steps: ReasoningSliderSteps
    private let label: (String?) -> String
    private let select: (String?) -> Void
    @Environment(\.isEnabled) private var enabled
    @State private var edit = ReasoningSliderEdit()

    public init(_ title: String, levels: [String], current: String?, allowsDefault: Bool = false,
                label: @escaping (String?) -> String, select: @escaping (String?) -> Void) {
        self.title = title
        self.steps = ReasoningSliderSteps(levels: levels, current: current, allowsDefault: allowsDefault)
        self.label = label
        self.select = select
    }

    public var body: some View {
        let value = label(steps.values[edit.displayed(in: steps)])
        VStack(spacing: 0) {
            HStack(spacing: 4) {
                Text(title).foregroundStyle(.secondary)
                Spacer(minLength: 0)
                Text(value).fontWeight(.medium)
            }
            .font(.caption)
            .lineLimit(1)
            .accessibilityHidden(steps.values.count > 1)
            if steps.values.count > 1 {
                Slider(value: Binding(get: { Double(edit.displayed(in: steps)) }, set: { newValue in
                    commit(edit.move(to: Int(newValue.rounded()), in: steps))
                }), in: 0...Double(steps.values.count - 1), step: 1, onEditingChanged: { editing in
                    if editing { edit.begin(steps) }
                    else { commit(edit.end(steps)) }
                })
                .tint(.primary)
                .frame(minHeight: modelControlHeight)
                .accessibilityLabel(title)
                .accessibilityValue(value)
                .accessibilityIdentifier("composer-reasoning-slider")
            }
        }
        .frame(minHeight: modelControlHeight)
        .help(title + " · " + value)
        .onDisappear { edit = ReasoningSliderEdit() }
    }

    private func commit(_ index: Int?) {
        if enabled, let index { select(steps.values[index]) }
    }
}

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
        .environment(\.colorScheme, .light)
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
