import SwiftUI

public enum DeviceAccessDirection: Sendable {
    case incoming, outgoing, mutual
}

private struct AccessHint {
    let anchor: Anchor<CGRect>
    let title: String
    let message: String
    let dismiss: @MainActor () -> Void
}

private struct AccessHintKey: PreferenceKey {
    static var defaultValue: AccessHint? { nil }
    static func reduce(value: inout AccessHint?, nextValue: () -> AccessHint?) {
        if let next = nextValue() { value = next }
    }
}

/// Presented outside the list so the card is never cropped by a row.
public extension View {
    func deviceAccessCards() -> some View {
        overlayPreferenceValue(AccessHintKey.self) { hint in
            if let hint { DeviceAccessCard(hint: hint) }
        }
    }
}

private struct DeviceAccessCard: View {
    let hint: AccessHint
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        GeometryReader { proxy in
            let rect = proxy[hint.anchor]
            let width = min(226, max(1, proxy.size.width - 24))
            let left = min(max(12, rect.midX - width / 2), proxy.size.width - width - 12)
            let above = rect.minY > 98
            let paper = scheme == .dark ? Color(white: 0.18) : .white
            ZStack(alignment: .topLeading) {
                #if os(iOS)
                Color.clear.contentShape(Rectangle()).onTapGesture { hint.dismiss() }
                #endif
                VStack(alignment: .leading, spacing: 3) {
                    Text(hint.title).font(.callout.weight(.semibold))
                    if !hint.message.isEmpty { Text(hint.message).font(.caption).foregroundStyle(.secondary) }
                }
                .padding(.vertical, 9).padding(.horizontal, 12)
                .frame(width: width, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)
                .background(paper, in: RoundedRectangle(cornerRadius: 10))
                .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(.primary.opacity(0.14)))
                .overlay(alignment: above ? .bottomLeading : .topLeading) {
                    Rectangle().fill(paper).frame(width: 9, height: 9).rotationEffect(.degrees(45))
                        .offset(x: min(width - 18, max(9, rect.midX - left - 4)), y: above ? 4 : -4)
                }
                .shadow(color: .black.opacity(0.13), radius: 7, y: 3)
                .frame(height: above ? max(0, rect.minY - 6) : nil, alignment: .bottom)
                .offset(x: left, y: above ? 0 : rect.maxY + 6)
                .allowsHitTesting(false)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
        #if os(macOS)
        .allowsHitTesting(false)
        #endif
    }
}

public struct DeviceAccessIndicator: View {
    private let direction: DeviceAccessDirection
    private let name: String
    private let localName: String
    @Environment(\.conversationStrings) private var strings
    @FocusState private var focused: Bool
    @State private var visible = false
    @State private var pending: Task<Void, Never>?

    public init(_ direction: DeviceAccessDirection, name: String, localName: String = "") {
        self.direction = direction
        self.name = name
        self.localName = localName
    }

    private var title: String { direction == .mutual ? strings("双向访问") : strings("单向访问") }
    private var message: String {
        let local = localName.isEmpty ? strings("本机") : localName
        switch direction {
        case .incoming: return strings.format("仅可从 %@ 访问 %@", name, local)
        case .outgoing: return strings.format("仅可从 %@ 访问 %@", local, name)
        case .mutual: return strings.format("%@ 和 %@ 可互相访问", local, name)
        }
    }

    private func dismiss() {
        pending?.cancel()
        visible = false
    }

    public var body: some View {
        Button {
            pending?.cancel()
            visible.toggle()
        } label: {
            Image(systemName: direction == .mutual ? "arrow.left.arrow.right" :
                    (direction == .incoming ? "arrow.left" : "arrow.right"))
                .font(.system(size: 11, weight: .bold))
                .foregroundStyle(direction == .incoming ? Color.purple : .blue, Color.purple)
                .frame(width: 19, height: 19)
                .background((direction == .incoming ? Color.purple : .blue).opacity(0.14), in: Circle())
                .padding(5).contentShape(Rectangle())
        }
        .buttonStyle(.corptieInline)
        .accessibilityLabel(Text(title + " · " + message))
        .focused($focused)
        .onChange(of: focused) { _, active in visible = active }
        .onKeyPress(.escape) { dismiss(); return .handled }
        .onHover { inside in
            pending?.cancel()
            if inside {
                pending = Task { @MainActor in
                    do { try await Task.sleep(for: .milliseconds(180)) } catch { return }
                    visible = true
                }
            } else { visible = false }
        }
        .onDisappear { dismiss() }
        .anchorPreference(key: AccessHintKey.self, value: .bounds) { anchor in
            visible ? AccessHint(anchor: anchor, title: title, message: message, dismiss: dismiss) : nil
        }
    }
}

#if os(macOS)
struct DeviceManagementButton: View {
    let action: () -> Void
    @State private var hovering = false
    @FocusState private var focused: Bool
    @Environment(\.conversationStrings) private var strings

    var body: some View {
        let title = strings("设备管理")
        Button(action: action) {
            Image(systemName: "gearshape").frame(width: 32, height: 32).contentShape(Rectangle())
        }
        .buttonStyle(.corptieInline)
        .accessibilityLabel(Text(title))
        .focused($focused)
        .onHover { hovering = $0 }
        .anchorPreference(key: AccessHintKey.self, value: .bounds) { anchor in
            hovering || focused ? AccessHint(anchor: anchor, title: title, message: "", dismiss: {}) : nil
        }
    }
}
#endif
