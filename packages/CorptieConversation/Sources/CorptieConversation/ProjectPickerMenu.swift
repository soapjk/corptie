import SwiftUI
#if os(macOS)
import AppKit
#endif

/// Keyboard and pointer changes stay inside the menu. They never refilter
/// the inventory or publish updates to the draft composer.
struct ProjectPickerMenu: View {
    @Binding var search: String
    let searchTitle: String
    let rows: [ProjectPickerRow]
    let create: ProjectPickerRow
    let chat: ProjectPickerRow
    @FocusState private var searching: Bool
    @State private var highlighted: ProjectPickerAction?

    #if os(macOS)
    private let width: CGFloat = 264
    #else
    @ScaledMetric private var mobileHeight: CGFloat = 44
    private let width: CGFloat = 340
    #endif

    private var rowHeight: CGFloat {
        #if os(macOS)
        29
        #else
        max(44, mobileHeight)
        #endif
    }

    private var actions: [ProjectPickerRow] { rows.filter { $0.action != nil } + [create, chat] }

    // The panel takes its initial height from this view. Leave space for
    // expanding a device without moving the search field on every keystroke.
    private var visibleRows: Int {
        if rows.contains(where: { if case .device = $0.action { true } else { false } }) { return 8 }
        return min(8, rows.count)
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 7) {
                Image(systemName: "magnifyingglass").foregroundStyle(.secondary).accessibilityHidden(true)
                TextField(searchTitle, text: $search)
                    .textFieldStyle(.plain)
                    .autocorrectionDisabled()
                    .focused($searching)
                    .accessibilityIdentifier("project-picker-search")
                    .onSubmit { confirm() }
                    .onKeyPress(.downArrow) { move(1) }
                    .onKeyPress(.upArrow) { move(-1) }
                    #if os(iOS)
                    .textInputAutocapitalization(.never)
                    .submitLabel(.search)
                    #endif
            }
            .padding(.horizontal, 15)
            .frame(height: rowHeight + 10)
            separator
            ScrollViewReader { scroll in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(rows) { row in
                            if let gitSettings = row.gitSettings {
                                HStack(spacing: 0) {
                                    button(row)
                                    gitSettings().padding(.trailing, 8)
                                }
                            } else if row.action != nil {
                                button(row)
                            } else {
                                let heading = if case .heading = row.id { true } else { false }
                                Text(row.title)
                                    .font(heading ? .caption.weight(.medium) : .callout)
                                    .foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                                    .padding(.horizontal, 10)
                                    .frame(maxWidth: .infinity, minHeight: rowHeight, alignment: .leading)
                                    .accessibilityAddTraits(heading ? .isHeader : [])
                                    .help(row.title)
                            }
                        }
                    }
                    .padding(.horizontal, 6)
                }
                .scrollBounceBehavior(.basedOnSize)
                .frame(minHeight: rowHeight, idealHeight: CGFloat(visibleRows) * rowHeight,
                       maxHeight: 8 * rowHeight)
                .onChange(of: highlighted) { _, action in
                    if let action, action != .create && action != .chat { scroll.scrollTo(ProjectPickerRow.ID.action(action)) }
                }
                .onChange(of: search) {
                    highlighted = nil
                    if let first = rows.first { scroll.scrollTo(first.id, anchor: .top) }
                }
            }
            .padding(.vertical, 4)
            separator
            VStack(spacing: 0) {
                button(create)
                button(chat)
            }
            .padding(.horizontal, 6)
            .padding(.top, 4)
            .padding(.bottom, 6)
        }
        .font(.body)
        .foregroundStyle(Color.primary)
        .frame(idealWidth: width, maxWidth: width)
        #if os(macOS)
        // A child panel can have a different appearance from the composer.
        // Resolve the opaque backing in the same environment as the labels.
        .background(WorkbenchCanvasSurface.defaultColor)
        #endif
        .onAppear { searching = true }
    }

    private var separator: some View {
        Divider().padding(.horizontal, 14).accessibilityHidden(true)
    }

    private func button(_ row: ProjectPickerRow) -> some View {
        let device = if case .device = row.action { true } else { false }
        return Button {
            row.perform?()
        } label: {
            HStack(spacing: 7) {
                if let icon = row.icon {
                    Image(systemName: icon)
                        .font(device ? .caption2 : .body)
                        .foregroundStyle(.secondary)
                        .frame(width: 14).accessibilityHidden(true)
                }
                Group {
                    if let project = row.projectTitle { ProjectTitleLabel(project) }
                    else { Text(row.title) }
                }
                    .font(device ? .caption.weight(.medium) : .body)
                    .foregroundStyle(row.action == .create || device ? Color.secondary : Color.primary)
                    .lineLimit(1).truncationMode(.middle)
                Spacer(minLength: 4)
                if row.selected {
                    Image(systemName: "checkmark").foregroundStyle(.secondary).accessibilityHidden(true)
                }
            }
            .padding(.horizontal, 10)
            .frame(maxWidth: .infinity, minHeight: rowHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(ProjectPickerButtonStyle(active: highlighted == row.action))
        .accessibilityLabel(row.title)
        .accessibilityAddTraits(row.selected ? .isSelected : [])
        .help(row.title)
    }

    private func move(_ delta: Int) -> KeyPress.Result {
        #if os(macOS)
        if (NSApp.keyWindow?.firstResponder as? NSTextView)?.hasMarkedText() == true { return .ignored }
        #endif
        let items = actions
        let current = items.firstIndex { $0.action == highlighted } ?? (delta > 0 ? -1 : items.count)
        highlighted = items[min(items.count - 1, max(0, current + delta))].action
        return .handled
    }

    private func confirm() {
        if let highlighted {
            actions.first { $0.action == highlighted }?.perform?()
        } else {
            rows.first { if case .project = $0.action { true } else { false } }?.perform?()
        }
    }
}

public struct ProjectPickerButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    @State private var hovering = false
    private let active: Bool

    public init(active: Bool = false) { self.active = active }

    public func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .modifier(CorptieInlineFeedback(pressed: configuration.isPressed, selected: active || (enabled && hovering),
                                            cornerRadius: 11))
            .onHover { hovering = $0 }
    }
}
