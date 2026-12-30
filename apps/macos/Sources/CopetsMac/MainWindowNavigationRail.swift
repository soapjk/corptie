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
    // Keep the fixed window controls outside the sliding pane. The menu can
    // occupy the titlebar controls' space only after the pane leaves.
    @Published private(set) var animationTarget: Bool?
    var requestedCollapse: Bool { animationTarget ?? collapsed }
    var showsTabMenu: Bool { collapsed && animationTarget == nil }

    func setAnimationTarget(_ target: Bool?) {
        if animationTarget != target { animationTarget = target }
    }

    struct WindowControls: Equatable {
        var inset: CGFloat = 78
        var centerY: CGFloat = MainWindowLayoutMetrics.titlebarHeight / 2
    }

    @Published var controls = WindowControls()
    @Published private(set) var width: CGFloat
    weak var controller: (any ProjectColumnControlling)?

    init(defaults: UserDefaults) {
        self.defaults = defaults
        collapsed = defaults.bool(forKey: Self.collapsedKey)
        let stored = defaults.double(forKey: "console.nativeSidebar.listWidth.v2")
        width = stored > 0 ? min(900, max(MainWindowMinimumSizePolicy.projectColumnMinimumWidth, stored))
            : MainWindowMinimumSizePolicy.projectColumnDefaultWidth
    }

    func settle(width: CGFloat) {
        if width >= MainWindowMinimumSizePolicy.projectColumnMinimumWidth, width != self.width { self.width = width }
    }

    func synchronize(_ value: Bool, persist: Bool = true) {
        guard collapsed != value else { return }
        collapsed = value
        if persist { defaults.set(value, forKey: Self.collapsedKey) }
    }

}
enum SidebarMotion {
    static let slide: TimeInterval = 0.18
    static let disclosure: TimeInterval = 0.16
    static let filter: TimeInterval = 0.08
    static let searchDuration: TimeInterval = 0.12
    static let search = Animation.timingCurve(0.22, 0.66, 0.25, 1, duration: searchDuration)
    static var settle: CAMediaTimingFunction { CAMediaTimingFunction(controlPoints: 0.22, 0.66, 0.25, 1) }
    static let glide = Animation.timingCurve(0.25, 0.08, 0.22, 1, duration: slide)
}

struct MainWindowNavigationRail: View {
    static let height: CGFloat = 46
    static let bottomInset: CGFloat = 12
    static let clearance = height + bottomInset + 6
    @Binding var selection: AppTab
    var deviceFilter: ConsoleDeviceFilter?
    @Namespace private var tabHighlight
    @State private var highlightedTab: AppTab?
    @State private var highlightID = 0
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        HStack(spacing: 10) {
            tabs
                .frame(height: Self.height)
                .background { surface }
            if let deviceFilter {
                deviceFilter.background {
                    surface.overlay { Circle().strokeBorder(.primary.opacity(0.07), lineWidth: 0.5) }
                }
            }
        }
        .frame(maxWidth: 320)
        .padding(.horizontal, 14)
        .padding(.bottom, Self.bottomInset)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("navigation-rail")
    }

    // On the square device button the same capsule draws a circle.
    private var surface: some View {
        Color.clear
            .modifier(SessionSidebarFunctionBarGlassModifier(regular: true))
            .overlay { Capsule().fill(WorkbenchStyle.sidebarColor.opacity(0.82)) }
            .shadow(color: .black.opacity(0.10), radius: 8, y: 3)
    }

    private var tabs: some View {
        HStack(spacing: 3) {
            ForEach(AppTab.allCases) { tab in
                Button {
                    selection = tab
                } label: {
                    Image(systemName: tab == .console ? "house" : tab.systemImage)
                        .font(.system(size: 15, weight: .light))
                        .frame(maxWidth: .infinity, minHeight: 32)
                        .foregroundStyle(selection == tab ? Color.primary : Color(nsColor: WorkbenchStyle.sidebarControlTint))
                        .background {
                            if (highlightedTab ?? selection) == tab {
                                Capsule().fill(Color.primary.opacity(0.08))
                                    .matchedGeometryEffect(id: highlightID, in: tabHighlight)
                                    .transition(.asymmetric(insertion: .opacity, removal: .identity))
                            }
                        }
                        .contentShape(Rectangle())
                }
                .buttonStyle(.corptieContainer)
                .help(tab.title)
                .accessibilityLabel(tab.title)
                .accessibilityAddTraits(selection == tab ? .isSelected : [])
                .accessibilityIdentifier(tab.navigationAccessibilityIdentifier)
            }
        }
        .onChange(of: selection, initial: true) { from, to in
            let adjacent = abs(to.index - from.index) == 1
            let motion: Animation = adjacent ? .easeOut(duration: 0.14) : .easeOut(duration: 0.10)
            withAnimation(reduceMotion || from == to ? nil : motion) {
                // Distant tabs must not sweep through unrelated destinations.
                if !adjacent { highlightID &+= 1 }
                highlightedTab = to
            }
        }
        .padding(.horizontal, 6)
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.isTabBar)
    }
}

struct MainSidebarHeading: View {
    private static let toggleWidth: CGFloat = 26
    private static let spacing: CGFloat = 6
    static let toggleInset = toggleWidth + spacing

    @ObservedObject private var sidebar = MainSidebar.shared
    @Binding var selection: AppTab
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var sidebarToggle: some View {
        let collapsed = sidebar.requestedCollapse
        let action = L10n(collapsed ? "Show Sidebar" : "Hide Sidebar")
        return Button {
            sidebar.controller?.setProjectColumnCollapsed(!sidebar.requestedCollapse)
        } label: {
            Image(systemName: "sidebar.left")
                .font(.system(size: 12, weight: .light))
                .foregroundStyle(Color(nsColor: WorkbenchStyle.sidebarControlTint))
                .frame(width: Self.toggleWidth, height: 24)
                .contentShape(Rectangle())
        }
        .buttonStyle(.corptieInline)
        .help(action)
        .accessibilityLabel(action)
        .accessibilityValue(L10n(collapsed ? "Collapsed" : "Expanded"))
        .accessibilityIdentifier("main-window.sidebar")
    }

    var body: some View {
        HStack(spacing: Self.spacing) {
            sidebarToggle
            if sidebar.showsTabMenu {
                Menu {
                    ForEach(AppTab.allCases) { tab in
                        Button { selection = tab } label: {
                            Label(tab.title, systemImage: selection == tab ? "checkmark" : tab.systemImage)
                        }
                    }
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: selection == .console ? "house" : selection.systemImage)
                            .font(.system(size: 13, weight: .light))
                            .foregroundStyle(Color(nsColor: WorkbenchStyle.sidebarControlTint))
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
                .transition(.opacity)
            }
        }
        .animation(reduceMotion || !sidebar.showsTabMenu ? nil : .easeOut(duration: 0.1),
                   value: sidebar.showsTabMenu)
        .padding(.leading, sidebar.controls.inset)
        .frame(height: MainWindowLayoutMetrics.titlebarHeight)
        .offset(y: sidebar.controls.centerY - MainWindowLayoutMetrics.titlebarHeight / 2)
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

    @MainActor init(available: CGFloat, sidebar: MainSidebar, window: SessionPageWindow = .main) {
        switch window {
        case .main:
            leading = sidebar.requestedCollapse ? max(228, min(sidebar.width + 1, available - 360)) : 0
        case .detached:
            leading = 60 // Three 20 pt window controls.
        }
        trailing = MainWindowLayoutMetrics.titlebarTrailingInset
        compact = available - leading - trailing < 275
    }
}

struct MainHeaderInset: ViewModifier {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var outerInset: CGFloat = 0
    @Environment(\.sessionPageWindow) private var window
    @ObservedObject private var sidebar = MainSidebar.shared
    func body(content: Content) -> some View {
        GeometryReader { proxy in
            let metrics = MainHeaderMetrics(available: proxy.size.width, sidebar: sidebar, window: window)
            content
                .environment(\.compactMainHeader, metrics.compact)
                .environment(\.wideTaskStatus, proxy.size.width - metrics.leading >= 600)
                .padding(.leading, metrics.leading)
                .animation(window == .main && sidebar.animationTarget != nil && !reduceMotion ? SidebarMotion.glide : nil, value: sidebar.requestedCollapse)
                .padding(.trailing, metrics.trailing - outerInset)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
        .frame(height: MainSidebar.height)
    }
}
