import AppKit
import SwiftUI
import CorptieConversation

// Legacy geometry for the detached compact-controls test harness.
enum MainNavigationRailLayout { static let width: CGFloat = 64 }

@MainActor
final class MainSidebar: ObservableObject {
    static let shared = MainSidebar(defaults: CorptieAppEnvironment.userDefaults)
    static let height = MainWindowPageLayoutMetrics.headerRowHeight
    static let collapsedKey = "main.sidebar.collapsed"
    static let tabKey = "main.sidebar.tab"
    private let defaults: UserDefaults
    @Published private(set) var collapsed: Bool
    @Published var controlsInset: CGFloat = 78
    @Published private(set) var width: CGFloat
    weak var controller: (any ProjectColumnControlling)?

    init(defaults: UserDefaults) {
        self.defaults = defaults
        collapsed = defaults.bool(forKey: Self.collapsedKey)
        let stored = defaults.double(forKey: "console.nativeSidebar.listWidth.v2")
        width = stored > 0 ? min(900, max(189, stored)) : MainWindowMinimumSizePolicy.projectColumnDefaultWidth
    }

    func settle(width: CGFloat) {
        if width >= 189, width != self.width { self.width = width }
    }

    func synchronize(_ value: Bool) {
        guard collapsed != value else { return }
        collapsed = value
        defaults.set(value, forKey: Self.collapsedKey)
    }

}
struct MainWindowNavigationRail: View {
    static let height: CGFloat = 46
    static let bottomInset: CGFloat = 12
    static let clearance = height + bottomInset + 6
    @Binding var selection: AppTab
    @State private var pressed: AppTab?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        HStack(spacing: 3) {
            ForEach(AppTab.allCases) { tab in
                Button {
                    if !reduceMotion {
                        withAnimation(.easeOut(duration: 0.08)) { pressed = tab } completion: {
                            guard pressed == tab else { return }
                            withAnimation(.easeOut(duration: 0.13)) { pressed = nil }
                        }
                    }
                    selection = tab
                } label: {
                    Image(systemName: tab == .console ? "house" : tab.systemImage)
                        .font(.system(size: 16, weight: selection == tab ? .semibold : .regular))
                        .scaleEffect(pressed == tab ? 0.86 : (selection == tab ? 1.09 : 1))
                        .frame(maxWidth: .infinity, minHeight: 32)
                        .foregroundStyle(selection == tab ? Color.primary : Color.secondary)
                        .background(selection == tab ? Color.primary.opacity(0.08) : .clear,
                                    in: Capsule())
                        .contentShape(Rectangle())
                }
                .buttonStyle(.corptieContainer)
                .help(tab.title)
                .accessibilityLabel(tab.title)
                .accessibilityAddTraits(selection == tab ? .isSelected : [])
                .accessibilityIdentifier(tab.navigationAccessibilityIdentifier)
            }
        }
        .padding(.horizontal, 6)
        .frame(maxWidth: 320)
        .frame(height: Self.height)
        .background {
            Color.clear
                .modifier(SessionSidebarFunctionBarGlassModifier(regular: true))
                .overlay { Capsule().fill(WorkbenchStyle.sidebarColor.opacity(0.82)) }
                .overlay { Capsule().strokeBorder(.primary.opacity(0.07), lineWidth: 0.5) }
                .shadow(color: .black.opacity(0.10), radius: 8, y: 3)
        }
        .padding(.horizontal, 14)
        .padding(.bottom, Self.bottomInset)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("navigation-rail")
    }
}

struct MainSidebarHeading: View {
    @ObservedObject private var sidebar = MainSidebar.shared
    @Binding var selection: AppTab

    var body: some View {
        HStack(spacing: 6) {
            MainWindowSidebarToggleButton(sidebar: sidebar)
                .frame(width: 26, height: 24)
            if sidebar.collapsed {
                Menu {
                    ForEach(AppTab.allCases) { tab in
                        Button { selection = tab } label: {
                            Label(tab.title, systemImage: selection == tab ? "checkmark" : tab.systemImage)
                        }
                    }
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: selection == .console ? "house" : selection.systemImage)
                        Text(selection.title).lineLimit(1)
                        Image(systemName: "chevron.down").font(.system(size: 9))
                    }
                    .font(.system(size: 13, weight: .medium))
                    .padding(.horizontal, 7).frame(height: 28)
                    .background(.primary.opacity(0.055), in: RoundedRectangle(cornerRadius: 7))
                }
                .corptieIconMenuStyle()
                .menuIndicator(.hidden)
                .accessibilityIdentifier("main-window.tab-menu")
            }
        }
        .padding(.leading, sidebar.controlsInset)
        .frame(height: MainWindowLayoutMetrics.titlebarHeight)
    }
}

private struct CompactMainHeaderKey: EnvironmentKey {
    static let defaultValue = false
}

private struct WideTaskStatusKey: EnvironmentKey {
    static let defaultValue = false
}

extension EnvironmentValues {
    var wideTaskStatus: Bool {
        get { self[WideTaskStatusKey.self] }
        set { self[WideTaskStatusKey.self] = newValue }
    }

    var compactMainHeader: Bool {
        get { self[CompactMainHeaderKey.self] }
        set { self[CompactMainHeaderKey.self] = newValue }
    }
}

struct MainHeaderMetrics {
    let leading: CGFloat
    let trailing: CGFloat
    let compact: Bool

    @MainActor init(available: CGFloat, sidebar: MainSidebar) {
        leading = sidebar.collapsed ? max(228, min(sidebar.width + 1, available - 360)) : 0
        trailing = MainWindowLayoutMetrics.titlebarTrailingInset
        compact = available - leading - trailing < 275
    }
}

struct MainHeaderInset: ViewModifier {
    var outerInset: CGFloat = 0
    @ObservedObject private var sidebar = MainSidebar.shared
    func body(content: Content) -> some View {
        GeometryReader { proxy in
            let metrics = MainHeaderMetrics(available: proxy.size.width, sidebar: sidebar)
            content
                .environment(\.compactMainHeader, metrics.compact)
                .environment(\.wideTaskStatus, proxy.size.width - metrics.leading >= 600)
                .padding(.leading, metrics.leading)
                .padding(.trailing, metrics.trailing - outerInset)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
        .frame(height: MainSidebar.height)
    }
}

