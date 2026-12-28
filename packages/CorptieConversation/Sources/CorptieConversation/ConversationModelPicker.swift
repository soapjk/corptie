import SwiftUI
import CorptieClientCore

#if os(macOS)
private let modelControlHeight: CGFloat = 26

struct ModelSelectionMotion {
    let namespace: Namespace.ID
    var listID = "providers"
    var duration: TimeInterval = 0.225
}

extension EnvironmentValues {
    @Entry var modelSelectionMotion: ModelSelectionMotion?
}
#else
private let modelControlHeight: CGFloat = 44
#endif

/// The caller owns Fast mode submission and its busy state.
public struct ConversationFastModeToggle: View {
    @Environment(\.conversationStrings) private var strings
    @Environment(\.isEnabled) private var enabled
    let mode: ComposerServiceTier?
    let hint: String
    let select: (String) -> Void

    public init(mode: ComposerServiceTier?, hint: String, select: @escaping (String) -> Void) {
        self.mode = mode
        self.hint = hint
        self.select = select
    }

    public var body: some View {
        Toggle(isOn: Binding(get: { mode?.isOn == true }, set: { enabled in
            if let tier = mode?.selection(enabled: enabled) { select(tier) }
        })) {
            #if os(iOS)
            HStack(spacing: 4) {
                Image(systemName: mode?.isOn == true ? "bolt.fill" : "bolt")
                    .foregroundStyle(mode?.isOn == true ? ComposerPalette.modelAccent : Color.secondary)
                Text("Fast")
            }.font(.subheadline.weight(.medium))
            #else
            Image(systemName: mode?.isOn == true ? "bolt.fill" : "bolt")
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(enabled && mode?.available == true ? ComposerPalette.modelAccent : Color.secondary)
                .frame(width: modelControlHeight, height: modelControlHeight)
                .contentShape(Rectangle())
            #endif
        }
        #if os(iOS)
        .toggleStyle(.switch)
        .controlSize(.small)
        .tint(ComposerPalette.modelAccent)
        .fixedSize()
        .frame(minHeight: modelControlHeight)
        #else
        .toggleStyle(.button)
        .buttonStyle(.corptieInline)
        #endif
        .disabled(mode?.available != true)
        .help(strings("Fast") + " · " + hint)
        .accessibilityLabel(Text("Fast", bundle: .module))
        .accessibilityHint(hint)
        .accessibilityIdentifier("composer-fast-mode")
    }
}

public struct ReasoningSliderSteps: Equatable {
    let values: [String]
    let selected: Int

    public var current: String? { values.indices.contains(selected) ? values[selected] : nil }

    public func stepped(by direction: Int) -> String? {
        guard direction == 1 || direction == -1, values.indices.contains(selected + direction) else { return nil }
        return values[selected + direction]
    }

    public init(levels: [String], current: String?, defaultLevel: String? = nil) {
        // A default selects an existing position, never an extra slider stop.
        values = levels
        selected = current.flatMap { levels.firstIndex(of: $0) }
            ?? defaultLevel.flatMap { levels.firstIndex(of: $0) }
            ?? levels.firstIndex(of: "medium") ?? 0
    }
}

/// Only a completed drag goes to the caller. An earlier save can fail during
/// the next drag, so track that drag against the catalog, not the saved value.
struct ReasoningSliderEdit {
    private var origin: ReasoningSliderSteps?
    private var position: Int?

    func displayed(in steps: ReasoningSliderSteps) -> Int {
        origin?.values == steps.values ? position ?? steps.selected : steps.selected
    }

    mutating func begin(_ steps: ReasoningSliderSteps) {
        origin = steps
        position = steps.selected
    }

    mutating func move(to index: Int, in steps: ReasoningSliderSteps) -> Int? {
        guard steps.values.indices.contains(index) else { return nil }
        guard origin != nil else { return index == steps.selected ? nil : index }
        guard origin?.values == steps.values else { return nil }
        position = index
        return nil
    }

    mutating func end(_ steps: ReasoningSliderSteps) -> Int? {
        defer { self = Self() }
        guard let origin, origin.values == steps.values,
              position != origin.selected, position != steps.selected else { return nil }
        return position
    }
}

public struct ConversationReasoningSlider: View {
    private let title: String
    private let steps: ReasoningSliderSteps
    private let label: (String) -> String
    private let select: (String) -> Void
    private let fastMode: ConversationFastModeToggle?
    @Environment(\.isEnabled) private var enabled
    #if os(iOS)
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    #endif
    @State private var edit = ReasoningSliderEdit()

    public init(_ title: String, levels: [String], current: String?, defaultLevel: String? = nil,
                fastMode: ConversationFastModeToggle? = nil,
                label: @escaping (String) -> String, select: @escaping (String) -> Void) {
        self.title = title
        self.steps = ReasoningSliderSteps(levels: levels, current: current, defaultLevel: defaultLevel)
        self.fastMode = fastMode
        self.label = label
        self.select = select
    }

    public var body: some View {
        if !steps.values.isEmpty { control }
    }

    private var control: some View {
        let value = label(steps.values[edit.displayed(in: steps)])
        return VStack(spacing: 0) {
            #if os(iOS)
            HStack(spacing: 8) {
                HStack(spacing: 8) {
                    Label(title, systemImage: "brain")
                    Text(value).foregroundStyle(ComposerPalette.modelAccent)
                }
                .font(.subheadline.weight(.medium))
                .accessibilityHidden(steps.values.count > 1)
                Spacer(minLength: 0)
                fastMode
            }
            #else
            HStack(spacing: 4) {
                Text(title).foregroundStyle(.secondary)
                Spacer(minLength: 0)
                Text(value).fontWeight(.medium)
            }
            .font(.caption)
            .lineLimit(1)
            .accessibilityHidden(steps.values.count > 1)
            #endif
            if steps.values.count > 1 {
                Slider(value: Binding(get: { Double(edit.displayed(in: steps)) }, set: { newValue in
                    commit(edit.move(to: Int(newValue.rounded()), in: steps))
                }), in: 0...Double(steps.values.count - 1), step: 1, onEditingChanged: { editing in
                    if editing { edit.begin(steps) }
                    else { commit(edit.end(steps)) }
                })
                .tint(enabled ? ComposerPalette.modelAccent : Color.secondary)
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
        guard enabled, let index else { return }
        #if os(iOS)
        withAnimation(ReasoningMotion.animation(reduceMotion: reduceMotion)) { select(steps.values[index]) }
        #else
        select(steps.values[index])
        #endif
    }
}

public struct ConversationModelPicker<Providers: View, Models: View, Options: View>: View {
    #if os(macOS)
    @Namespace private var providerSelection
    @Namespace private var modelSelection
    #endif
    @Binding var search: String
    let searchTitle: String
    let refreshTitle: String
    let refresh: () -> Void
    let reasoningPending: Bool
    let modelListID: String
    let restoringSelection: Bool
    let providers: Providers
    let models: Models
    let options: Options

    public init(search: Binding<String>, searchTitle: String, refreshTitle: String, reasoningPending: Bool = false,
                modelListID: String = "", restoringSelection: Bool = false, refresh: @escaping () -> Void,
                @ViewBuilder providers: () -> Providers, @ViewBuilder models: () -> Models,
                @ViewBuilder options: () -> Options) {
        _search = search
        self.searchTitle = searchTitle
        self.refreshTitle = refreshTitle
        self.refresh = refresh
        self.reasoningPending = reasoningPending
        self.modelListID = modelListID
        self.restoringSelection = restoringSelection
        self.providers = providers()
        self.models = models()
        self.options = options()
    }

    public var body: some View {
        HStack(alignment: .top, spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 3) { providers }.padding(6)
                    #if os(macOS)
                    .environment(\.modelSelectionMotion, ModelSelectionMotion(namespace: providerSelection))
                    #endif
            }.frame(width: 122).disabled(reasoningPending)
            Divider()
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    TextField(searchTitle, text: $search)
                    Button(action: refresh) {
                        Image(systemName: "arrow.clockwise").frame(width: 22, height: 22)
                    }.buttonStyle(.corptieInline).accessibilityLabel(refreshTitle)
                        .disabled(reasoningPending)
                }
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 2) { models }
                        #if os(macOS)
                        .environment(\.modelSelectionMotion, ModelSelectionMotion(
                            namespace: modelSelection, listID: modelListID, duration: restoringSelection ? 0.18 : 0.225))
                        #endif
                }
                .disabled(reasoningPending)
                options
            }.padding(10).frame(maxWidth: .infinity)
        }
        .environment(\.colorScheme, .light)
    }
}

public struct ConversationModelRow: View {
    let title: String
    let selected: Bool
    let highlighted: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let action: () -> Void

    public init(_ title: String, selected: Bool, highlighted: Bool? = nil, action: @escaping () -> Void) {
        self.title = title
        self.selected = selected
        self.highlighted = highlighted ?? selected
        self.action = action
    }

    public var body: some View {
        Button(action: action) {
            HStack {
                Text(title).lineLimit(2)
                Spacer()
                #if os(iOS)
                if selected { Image(systemName: "checkmark.circle.fill").font(.title3) }
                #else
                // Reserve the mark column so confirmation never reflows a two-line name.
                ZStack {
                    if selected {
                        Image(systemName: "checkmark").transition(.opacity)
                    } else if highlighted {
                        Image(systemName: "clock").foregroundStyle(.secondary).transition(.identity)
                    }
                }
                .frame(width: 14, height: 14)
                .animation(reduceMotion ? nil : .easeInOut(duration: 0.16), value: selected)
                #endif
            }
            #if os(iOS)
            .font(.body.weight(selected ? .semibold : .regular))
            .foregroundStyle(selected ? ComposerPalette.modelAccent : Color.primary)
            .padding(.horizontal, 6)
            .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
            .contentShape(Rectangle())
            #else
            .padding(5)
            #endif
        }
        #if os(iOS)
        .buttonStyle(.corptieShaped)
        #else
        .buttonStyle(.corptieRow(selected: highlighted))
        #endif
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}
