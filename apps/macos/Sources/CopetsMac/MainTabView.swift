import AppKit
import CorptieConversation
import CorptieClientCore
import SwiftUI

// Sessions 与控制台共用的栏位几何，确保 sidebar 与详情卡片宽度稳定。
enum TwoPaneLayoutMetrics {
    static let sidebarWidth: CGFloat = 300
    static let sidebarMaximumWidth: CGFloat = 520
    static let detailCardWidth: CGFloat = 300
    static let contentPadding: CGFloat = 16
    static let cardCornerRadius: CGFloat = 12
}

enum MainWindowLayoutMetrics {
    static let titlebarHeight: CGFloat = 32
    static let taskSurfaceWidth: CGFloat = 220
    static let titlebarTrailingInset: CGFloat = 12

}

enum MainWindowPageLayoutMetrics {
    static let outerPadding: CGFloat = 6
    static let columnSpacing: CGFloat = 6
    /// Shared first-row centre for the sidebar controls and conversation title/actions.
    static let headerPrimaryRowHeight: CGFloat = 28
    /// The conversation accessory stays compact; the sidebar sizes its two rows naturally.
    static let headerRowHeight: CGFloat = 52
    static let sidebarCreationRowHeight: CGFloat = 34
    static let sidebarHeaderRowSpacing: CGFloat = 4
    static let sidebarHeaderBottomInset: CGFloat = 0
    static let cardCornerRadius: CGFloat = 10
    static let cardShadowOpacity = 0.09
    static let cardShadowRadius: CGFloat = 4

    static var halfColumnSpacing: CGFloat { columnSpacing / 2 }
}

enum MainWindowPageCardAppearance: Equatable {
    case standard
    case lightweight
}

private struct MainWindowPageCardModifier: ViewModifier {
    @Environment(\.colorScheme) private var scheme
    @Environment(\.colorSchemeContrast) private var contrast
    let appearance: MainWindowPageCardAppearance

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: MainWindowPageLayoutMetrics.cardCornerRadius, style: .continuous)
        let dark = scheme == .dark
        let lightweight = appearance == .lightweight
        let level = dark ? (lightweight ? 0.145 : 0.17) : (lightweight ? 0.97 : 1.0)
        let opacity = contrast == .increased || dark ? 0.22 : MainWindowPageLayoutMetrics.cardShadowOpacity
        content
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            .clipShape(shape)
            .background {
                shape.fill(Color(white: level))
                    .shadow(color: .black.opacity(opacity),
                            radius: lightweight ? 2 : MainWindowPageLayoutMetrics.cardShadowRadius, y: 1)
            }
    }
}

extension View {
    func mainWindowPageCard(_ appearance: MainWindowPageCardAppearance = .standard) -> some View {
        modifier(MainWindowPageCardModifier(appearance: appearance))
    }
}

// 顶层 Tab 枚举。会话已经并入统一控制台，不再保留独立 Sessions 入口。
// Roles 与 Memory 是管理型页面，随设置一起承载，不再占用一级导航。
enum AppTab: String, CaseIterable, Identifiable {
    case console
    case automations
    case worktrees
    case resources
    case settings

    var id: String { rawValue }
    var navigationAccessibilityIdentifier: String {
        self == .settings ? "main-window.settings" : "main-tab.\(rawValue)"
    }

    var extendsUnderTransparentTitlebar: Bool {
        self == .console || self == .worktrees || self == .settings
    }

    // Tab 在栏中的顺序，用于判断页面切换的滑动方向（前进/后退）。
    var index: Int {
        switch self {
        case .console: 0
        case .automations: 1
        case .worktrees: 2
        case .resources: 3
        case .settings: 4
        }
    }

    @MainActor var title: String {
        switch self {
        case .console: L10n("Workbench")
        case .automations: L10n("Automations")
        case .worktrees: L10n("Worktrees")
        case .resources: L10n("资源管理")
        case .settings: L10n("Settings")
        }
    }

    var systemImage: String {
        switch self {
        case .console: "circle.hexagongrid.fill"
        case .automations: "bolt.badge.clock"
        case .worktrees: "arrow.triangle.branch"
        case .resources: "folder"
        case .settings: "gearshape"
        }
    }
}

struct MainTabTransition: Equatable {
    let from: AppTab
    let to: AppTab
}

/// Retains visited pages and their local state. Only the selected host is visible
/// and laid out; a short opacity animation never moves or reflows page content.
@MainActor
final class MainTabPageContainer: NSView {
    static let defaultAnimationDuration: TimeInterval = 0.12

    private let pageProvider: (AppTab) -> NSView
    private let animationDuration: TimeInterval
    private var pages: [AppTab: NSView] = [:]
    private var transitionGeneration: UInt = 0
    private(set) var selectedTab: AppTab?
    private(set) var transition: MainTabTransition?
    private(set) var activePageLayoutCount = 0

    init(
        animationDuration: TimeInterval = MainTabPageContainer.defaultAnimationDuration,
        pageProvider: @escaping (AppTab) -> NSView
    ) {
        self.animationDuration = animationDuration
        self.pageProvider = pageProvider
        super.init(frame: .zero)
        wantsLayer = true
        layer?.backgroundColor = NSColor.clear.cgColor
        layer?.masksToBounds = true
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        layer?.backgroundColor = NSColor.clear.cgColor
    }

    func select(_ tab: AppTab, animated: Bool = true) {
        guard selectedTab != tab else {
            if !animated, transition != nil {
                finishTransition(generation: transitionGeneration)
            }
            return
        }
        if transition != nil {
            // A fade can be interrupted immediately; never queue the next click.
            finishTransition(generation: transitionGeneration)
        }

        guard let previousTab = selectedTab else {
            let page = page(for: tab)
            selectedTab = tab
            attach(page, for: tab)
            resetLayer(of: page)
            updateVisibilityAndAccessibility()
            return
        }

        let oldPage = page(for: previousTab)
        let newPage = page(for: tab)
        let nextTransition = MainTabTransition(from: previousTab, to: tab)

        selectedTab = tab
        transition = nextTransition
        transitionGeneration &+= 1
        let generation = transitionGeneration

        oldPage.autoresizingMask = []
        attach(newPage, for: tab)
        updateVisibilityAndAccessibility()

        guard animated, animationDuration > 0, bounds.width > 0 else {
            finishTransition(generation: generation)
            return
        }
        animate(newPage: newPage, generation: generation)
    }

    var cachedPageCount: Int { pages.count }
    var attachedPageCount: Int { subviews.count }
    var attachedTabs: [AppTab] {
        pages.compactMap { tab, page in page.superview === self ? tab : nil }
            .sorted { $0.index < $1.index }
    }
    var visibleTabs: [AppTab] {
        pages.compactMap { tab, page in
            page.superview === self && !page.isHidden ? tab : nil
        }
        .sorted { $0.index < $1.index }
    }

    func cachedPage(for tab: AppTab) -> NSView? {
        pages[tab]
    }

    /// Deterministic completion hook used by reduced-motion updates and tests.
    func finishActiveTransition() {
        guard transition != nil else { return }
        finishTransition(generation: transitionGeneration)
    }

    private func page(for tab: AppTab) -> NSView {
        if let page = pages[tab] { return page }
        let created = pageProvider(tab)
        created.autoresizingMask = []
        created.wantsLayer = true
        pages[tab] = created
        return created
    }

    private func attach(_ page: NSView, for tab: AppTab) {
        if page.superview !== self {
            addSubview(page)
        }
        if page.frame != bounds {
            page.frame = bounds
            activePageLayoutCount += 1
        }
        page.autoresizingMask = [.width, .height]
        page.isHidden = false
    }

    private func animate(newPage: NSView, generation: UInt) {
        guard let layer = newPage.layer else { return }
        resetLayer(of: newPage)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        CATransaction.setCompletionBlock { [weak self] in
            Task { @MainActor [weak self] in
                self?.finishTransition(generation: generation)
            }
        }
        let opacity = CABasicAnimation(keyPath: "opacity")
        opacity.fromValue = Float.zero
        opacity.toValue = Float(1)
        opacity.duration = animationDuration
        opacity.timingFunction = CAMediaTimingFunction(name: .easeOut)
        layer.add(opacity, forKey: "main-tab-opacity")
        CATransaction.commit()
    }

    private func finishTransition(generation: UInt) {
        guard generation == transitionGeneration, transition != nil else { return }
        if let page = selectedTab.flatMap({ pages[$0] }) {
            page.layer?.removeAnimation(forKey: "main-tab-opacity")
            resetLayer(of: page)
        }
        transition = nil
        updateVisibilityAndAccessibility()
    }

    private func updateVisibilityAndAccessibility() {
        for (tab, page) in pages {
            let participates = tab == selectedTab
            page.isHidden = !participates
            // Keep the window binding and local SwiftUI state. Only the active
            // page follows AppKit's native autoresizing; hidden pages keep their
            // last size and catch up once when selected.
            page.autoresizingMask = participates ? [.width, .height] : []
            page.setAccessibilityHidden(!participates)
        }
    }

    private func resetLayer(of page: NSView) {
        guard let layer = page.layer else { return }
        layer.setValue(CGFloat.zero, forKeyPath: "transform.translation.x")
        layer.opacity = 1
    }
}

/// Only visit the outer panes. Stopping at each scroll view keeps the cost
/// independent of transcript length, list rows, and nested editors.
@MainActor
enum MainTabScrollIndicators {
    static func configure(in view: NSView) {
        guard !view.isHidden else { return }
        if let scroll = view as? NSScrollView {
            if scroll.hasVerticalScroller, !(scroll.documentView is NSTextView) {
                // SwiftUI owns the scroller style of its outline lists. Changing
                // their viewport width here can re-enter layout during disclosure.
                ProjectNavigationScrollStyle.configureIndicator(scroll, forceOverlay: !(scroll.documentView is NSOutlineView))
            }
            return
        }
        for child in view.subviews { configure(in: child) }
    }
}

final class MainTabHostingView<Content: View>: NSHostingView<Content> {
    override func layout() {
        super.layout()
        if !inLiveResize { MainTabScrollIndicators.configure(in: self) }
    }

    override func viewDidEndLiveResize() {
        super.viewDidEndLiveResize()
        MainTabScrollIndicators.configure(in: self)
    }
}

private struct MainTabPageHost: NSViewRepresentable {
    let selection: AppTab
    let router: AppTabRouter
    let resizeState: MainWindowResizeState
    @Environment(\.accessibilityReduceMotion) private var accessibilityReduceMotion

    func makeNSView(context: Context) -> MainTabPageContainer {
        let container = MainTabPageContainer { tab in
            let root: AnyView
            switch tab {
            case .console:
                root = AnyView(UnifiedConsoleView())
            case .automations:
                root = AnyView(AutomationsView())
            case .worktrees:
                root = AnyView(WorktreeManagementView())
            case .resources:
                root = AnyView(MacResourcePage(router: router))
            case .settings:
                root = AnyView(SettingsView())
            }
            let hostingView = MainTabHostingView(
                rootView: root
                    .ignoresSafeArea(.container, edges: .top)
                    .environmentObject(router)
                    .environmentObject(resizeState)
                    .environmentObject(router.sidebarState(for: tab))
            )
            hostingView.sizingOptions = []
            hostingView.layerContentsRedrawPolicy = .onSetNeedsDisplay
            return hostingView
        }
        container.select(selection, animated: false)
        return container
    }

    func updateNSView(_ container: MainTabPageContainer, context: Context) {
        container.select(selection, animated: !accessibilityReduceMotion && !resizeState.isLiveResize)
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView: MainTabPageContainer, context: Context) -> CGSize? {
        CGSize(width: proposal.width ?? 1000, height: proposal.height ?? 700)
    }
}

enum MemoryFocus: Equatable, Hashable {
    case owner(type: String, id: String)
    case message(MessageMemorySource, requestID: UUID)
}

@MainActor
final class MemoryNavigationState: ObservableObject {
    @Published var focus: MemoryFocus?
}

// MARK: - 左侧导航与常驻页面

struct MainWindowContentView: View {
    @StateObject private var router = AppTabRouter.shared
    @StateObject private var selectionState = AppTabRouter.shared.selectionState
    @EnvironmentObject private var resizeState: MainWindowResizeState

    var body: some View {
        let selection = Binding(get: { selectionState.selectedTab }, set: { router.selectFromNavigationRail($0) })
        ConsoleWindowSplitView(mode: .sessionList, isActive: true, sharedSidebar: MainSidebar.shared) {
            VStack(spacing: 0) {
                Spacer(minLength: 0).frame(height: MainSidebar.height)
                Divider()
                MainSidebarSlot(tab: selectionState.selectedTab)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                Divider()
                MainWindowNavigationRail(selection: selection)
            }
            .background(WorkbenchStyle.sidebarColor)
            .ignoresSafeArea(.container, edges: .top)
        } detail: {
            MainTabPageHost(selection: selectionState.selectedTab, router: router, resizeState: resizeState)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .ignoresSafeArea(.container, edges: .top)
        }
        .overlay(alignment: .topLeading) { MainSidebarHeading(selection: selection) }
        .ignoresSafeArea(.container, edges: .top)
        .background {
            if selectionState.selectedTab == .console || selectionState.selectedTab == .worktrees {
                WorkbenchStyle.canvas
            } else {
                LocalWallpaperCanvas(fallbackColor: Color(nsColor: .windowBackgroundColor))
            }
        }
        .overlay(alignment: .topTrailing) {
            MainWindowTaskSurfaceView()
                .padding(.trailing, 40)
        }
        // MainTabPageContainer and MainWindowSurfaceContainer already clip to
        // window bounds. A SwiftUI clip here uses the safe-area layout bounds
        // and cuts off the full-height sidebar beneath the title bar.
        .environmentObject(router)
        .transaction { transaction in
            if resizeState.isLiveResize {
                transaction.animation = nil
                transaction.disablesAnimations = true
            }
        }
    }
}

/// A separately composited, constant-size title-bar surface. Keeping these
/// edge-anchored controls outside the coalesced main content prevents their
/// glyphs and frames from stretching and snapping at root layout commits.
struct MainWindowFixedChromeView: View {
    var body: some View {
        MainWindowChromeControls()
    }
}

/// The trailing status surface owns the same leaf renderer previously attached
/// as a root overlay. Its publications cannot invalidate content or tab layout.
struct MainWindowTaskSurfaceView: View {
    @ObservedObject private var sidebar = MainSidebar.shared
    @State private var presented = false

    var body: some View {
        GeometryReader { proxy in
            let detailWidth = proxy.size.width + 40 - (sidebar.collapsed ? 0 : sidebar.width + 1)
            let metrics = MainHeaderMetrics(available: detailWidth, sidebar: sidebar)
            Group {
                if metrics.trailing > 72 {
                    MainWindowBackgroundTaskOverlay()
                        .frame(width: MainWindowLayoutMetrics.taskSurfaceWidth, alignment: .trailing)
                } else {
                    Button { presented.toggle() } label: {
                        Image(systemName: "clock.arrow.circlepath").frame(width: 24, height: 24)
                    }
                    .buttonStyle(.corptieInline)
                    .help(L10n("后台任务"))
                    .popover(isPresented: $presented) {
                        MainWindowBackgroundTaskOverlay()
                            .frame(width: MainWindowLayoutMetrics.taskSurfaceWidth).frame(minHeight: 28)
                            .padding(8)
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .trailing)
        }
        .frame(height: MainWindowLayoutMetrics.titlebarHeight)
    }
}

/// Keeps fixed window actions isolated from the resident tab page hierarchy.
private struct MainWindowChromeControls: View {
    @ObservedObject private var windowState = MainWindowPresentationState.shared

    var body: some View {
        HStack(spacing: 8) {
            Button {
                AppDelegate.shared?.setMainWindowPinned(!windowState.isPinned)
            } label: {
                chromeIcon(
                    systemName: windowState.isPinned ? "pin.fill" : "pin",
                    isActive: windowState.isPinned
                )
            }
            .buttonStyle(.corptieInline)
            .help(L10n(windowState.isPinned ? "Disable Always on Top" : "Enable Always on Top"))
            .accessibilityLabel(L10n("Always on Top"))
            .accessibilityValue(L10n(windowState.isPinned ? "On" : "Off"))
            .accessibilityIdentifier("main-window.pin")

        }
    }

    private func chromeIcon(systemName: String, isActive: Bool) -> some View {
        Image(systemName: systemName)
            .font(.system(size: 13, weight: isActive ? .semibold : .medium))
            .foregroundStyle(isActive ? Color.accentColor : Color.secondary)
            .frame(width: 24, height: 22)
            .background {
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(isActive ? Color.accentColor.opacity(0.22) : Color.clear)
            }
            .contentShape(Rectangle())
    }
}

/// The same AppKit hit target stays above the split in either state.
struct MainWindowSidebarToggleButton: NSViewRepresentable {
    @ObservedObject var sidebar: MainSidebar

    func makeNSView(context: Context) -> MainWindowSidebarNSButton {
        MainWindowSidebarNSButton(shared: sidebar)
    }

    // The intrinsic AppKit button height can extend into the window resize edge.
    func sizeThatFits(_ proposal: ProposedViewSize, nsView: MainWindowSidebarNSButton, context: Context) -> CGSize? {
        proposal.replacingUnspecifiedDimensions(by: CGSize(width: 26, height: 24))
    }

    func updateNSView(_ button: MainWindowSidebarNSButton, context: Context) {
        button.refreshAppearance()
    }
}

@MainActor
enum MainWindowSidebarButtonAppearance {
    private static let symbolConfiguration = NSImage.SymbolConfiguration(
        pointSize: 13,
        weight: .medium
    )

    static func image(isVisible: Bool) -> NSImage? {
        if isVisible {
            return NSImage(systemSymbolName: "sidebar.left", accessibilityDescription: nil)?
                .withSymbolConfiguration(symbolConfiguration)
        }
        return collapsedImage
    }

    /// SF Symbols does not provide a `sidebar.left.slash` variant. Compose it
    /// once so the closed state retains the familiar sidebar silhouette while
    /// remaining a cheap image swap during tab changes and repeated toggles.
    private static let collapsedImage: NSImage? = {
        guard let sidebar = NSImage(
            systemSymbolName: "sidebar.left",
            accessibilityDescription: nil
        )?.withSymbolConfiguration(symbolConfiguration),
        let slash = NSImage(
            systemSymbolName: "line.diagonal",
            accessibilityDescription: nil
        )?.withSymbolConfiguration(
            NSImage.SymbolConfiguration(pointSize: 11, weight: .medium)
        ) else {
            return nil
        }

        let image = NSImage(size: sidebar.size, flipped: false) { bounds in
            sidebar.draw(in: bounds)
            slash.draw(in: bounds.insetBy(dx: 1, dy: 0))
            return true
        }
        image.isTemplate = true
        return image
    }()
}

@MainActor
final class MainWindowSidebarNSButton: NSButton {
    private var visible: () -> Bool
    private var toggle: () -> Void

    convenience init(shared: MainSidebar) {
        self.init(visible: { !shared.collapsed }, toggle: {
            shared.controller?.setProjectColumnCollapsed(!shared.collapsed)
        })
    }

    convenience init(sidebarState: TabSidebarState) {
        self.init(visible: { sidebarState.isVisible }, toggle: { sidebarState.toggle() })
    }

    private init(visible: @escaping () -> Bool, toggle: @escaping () -> Void) {
        self.visible = visible
        self.toggle = toggle
        super.init(frame: NSRect(x: 0, y: 0, width: 24, height: 22))
        target = self
        action = #selector(toggleSidebar)
        isBordered = false
        imagePosition = .imageOnly
        focusRingType = .none
        setAccessibilityIdentifier("main-window.sidebar")
        setAccessibilityLabel(L10n("Sidebar"))
        refreshAppearance()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func bind(to sidebarState: TabSidebarState) {
        visible = { sidebarState.isVisible }
        toggle = { sidebarState.toggle() }
        refreshAppearance()
    }

    override func becomeFirstResponder() -> Bool {
        guard super.becomeFirstResponder() else { return false }
        needsDisplay = true
        return true
    }

    override func resignFirstResponder() -> Bool {
        guard super.resignFirstResponder() else { return false }
        needsDisplay = true
        return true
    }

    override func draw(_ dirtyRect: NSRect) {
        // Match the inline toolbar buttons without an external AppKit focus ring.
        if isEnabled, window?.firstResponder === self {
            NSColor.labelColor.withAlphaComponent(0.12).setFill()
            NSBezierPath(roundedRect: bounds, xRadius: 5, yRadius: 5).fill()
        }
        super.draw(dirtyRect)
    }

    @objc private func toggleSidebar() {
        toggle()
        // Keep the control truthful in the same event turn. SwiftUI will also
        // call updateNSView after the observable state publication.
        refreshAppearance()
    }

    func refreshAppearance() {
        let isVisible = visible()
        image = MainWindowSidebarButtonAppearance.image(isVisible: isVisible)
        contentTintColor = WorkbenchStyle.sidebarControlTint
        toolTip = L10n(isVisible ? "Hide Sidebar" : "Show Sidebar")
        setAccessibilityValue(L10n(isVisible ? "Expanded" : "Collapsed"))
    }
}

/// The main-window notification renderer is intentionally a leaf view.
///
/// Keeping these observable dependencies out of `MainTabView` prevents task and
/// connection publications from invalidating the tab container. Its parent uses
/// an overlay, so this view's changing intrinsic content size is also excluded
/// from the tab header's layout calculation.
private struct MainWindowBackgroundTaskOverlay: View {
    @StateObject private var backendClient = BackendClient.shared
    @StateObject private var entityClient = EntityAPIClient.shared
    @StateObject private var backgroundTasks = BackgroundTaskCenter.shared

    var body: some View {
        Group {
            if !backendClient.isOnline,
               entityClient.projectsLoadError != nil,
               !backgroundTasks.records.contains(where: {
                   $0.id == BackgroundTaskCenter.backendConnectionTaskID
                       && $0.state != .succeeded
               }) {
                Label(L10n("Connecting to the server…"), systemImage: "network")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .allowsHitTesting(false)
            } else {
                BackgroundTaskStatusBar(center: backgroundTasks)
            }
        }
    }
}

// 跨 Tab 导航路由器：让「控制台 → 打开对话」能切到 Sessions Tab 并选中对应会话。
// 同时持有侧栏可见性状态，供各 NavigationSplitView 页面共享（自定义左上角开关按钮控制）。
enum SessionNavigationSource: Equatable {
    case userSelection
    case createdSession
    case notificationClick
    case deepLink
}

@MainActor
final class AppTabRouter: ObservableObject {
    static let shared = AppTabRouter(defaults: CorptieAppEnvironment.userDefaults)
    private let preferences: UserDefaults?

    init(defaults: UserDefaults? = nil) {
        preferences = defaults
        if let raw = defaults?.string(forKey: MainSidebar.tabKey), let tab = AppTab(rawValue: raw), tab != .console {
            sidebarState(for: .console).setSelected(false)
            sidebarState(for: tab).setSelected(true)
            selectionState.selectedTab = tab
        }
    }

    let selectionState = AppTabSelectionState()
    let memoryNavigation = MemoryNavigationState()
    var selectedTab: AppTab { selectionState.selectedTab }
    // 待选中的 session id：Sessions Tab 出现后消费它并清空。
    @Published var pendingSessionId: String?
    @Published private(set) var pendingTaskId: String?
    @Published private(set) var pendingSessionNavigationSource: SessionNavigationSource?
    @Published var pendingAutomationId: String?
    /// 角色与记忆是设置内的分类。它们仍需从会话/任务详情直达，
    /// 因此跳转请求以「目标设置分类」表达，而不是新增一级页面。
    @Published var pendingSettingsTab: SettingsTab?
    @Published var pendingQuota: ProviderQuotaDestination?

    func openProviderQuota(_ providerID: String?, hostID: String = "local") {
        pendingQuota = ProviderQuotaDestination(hostID: hostID, providerID: providerID)
        pendingSettingsTab = .provider
        selectTab(.settings)
    }
    @Published var processingTarget: ConflictProcessingTarget?
    @Published private(set) var pendingWorktreeNavigation: WorktreeNavigationRequest?
    @Published var navigationError: String?
    @Published var resourceFocus: ClientResourceFocus?

    func openResource(_ focus: ClientResourceFocus) {
        resourceFocus = focus
        selectTab(.resources)
    }

    // Each resident page owns a distinct observable state. Updating one tab's
    // sidebar therefore does not publish into the other five page subtrees.
    private let sidebarStates: [AppTab: TabSidebarState] = Dictionary(
        uniqueKeysWithValues: AppTab.allCases.map { ($0, TabSidebarState(tab: $0)) }
    )

    func sidebarState(for tab: AppTab) -> TabSidebarState {
        // AppTab.allCases is the source used to build the dictionary, so a
        // missing value is a programming error rather than recoverable input.
        guard let state = sidebarStates[tab] else {
            preconditionFailure("Missing sidebar state for \(tab.rawValue)")
        }
        return state
    }

    func selectFromNavigationRail(_ tab: AppTab) {
        guard tab == .worktrees, let session = BackendClient.shared.selectedSession else {
            selectTab(tab)
            return
        }
        let workspace = session.external?.workspace
        let repositoryID = workspace?.repositoryId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let path = workspace?.path ?? session.external?.cwd
        if repositoryID?.isEmpty != false && workspace?.id == nil && workspace?.repositoryPath == nil {
            let state = BackendClient.shared.appState
            // Project inventory only distinguishes a repository-free Work. It never supplies a navigation ID.
            if session.projectId == nil || (state.isReachable && state.syncError == nil
                && session.projectId.flatMap({ state.project($0) }).map({ project in
                    !state.state.repositories.values.contains { $0.workspaceId == project.workspaceId }
                }) == true) {
                pendingWorktreeNavigation = nil
                selectTab(tab)
                return
            }
        }
        pendingWorktreeNavigation = WorktreeNavigationRequest(target: .init(
            repositoryId: repositoryID, worktreeId: workspace?.id, worktreePath: path,
            fromSessionTab: true))
        selectTab(tab)
    }

    func selectTab(_ tab: AppTab) {
        guard tab != selectedTab else { return }
        sidebarState(for: selectedTab).setSelected(false)
        sidebarState(for: tab).setSelected(true)
        PerfStopwatch.event("Tab切换", value: 1)
        selectionState.selectedTab = tab
        preferences?.set(tab.rawValue, forKey: MainSidebar.tabKey)
    }

    func openSession(_ sessionId: String, source: SessionNavigationSource) {
        navigationError = nil
        pendingTaskId = nil
        pendingSessionNavigationSource = source
        pendingSessionId = sessionId
        selectTab(.console)
    }

    func openTaskSession(
        taskId: String,
        sessionId: String,
        source: SessionNavigationSource
    ) {
        navigationError = nil
        pendingTaskId = taskId
        pendingSessionNavigationSource = source
        pendingSessionId = sessionId
        selectTab(.console)
    }

    func consumeSessionNavigation(_ requestedSessionId: String) {
        guard pendingSessionId == requestedSessionId else { return }
        pendingSessionId = nil
        pendingTaskId = nil
        pendingSessionNavigationSource = nil
    }

    func openAutomation(_ automationId: String) {
        navigationError = nil
        pendingAutomationId = automationId
        selectTab(.automations)
    }

    func openMemory(ownerType: String, ownerId: String) {
        pendingSettingsTab = .memory
        selectTab(.settings)
        memoryNavigation.focus = .owner(type: ownerType, id: ownerId)
    }

    func openMessageMemories(sessionID: String, itemID: String) {
        pendingSettingsTab = .memory
        selectTab(.settings)
        memoryNavigation.focus = .message(.init(sessionID: sessionID, itemID: itemID), requestID: UUID())
    }

    func consumeAutomation(_ automationId: String) {
        if pendingAutomationId == automationId { pendingAutomationId = nil }
    }

    func openWorktrees(repositoryId: String?, worktreeId: String?, worktreePath: String?, jobId: String? = nil) {
        pendingWorktreeNavigation = WorktreeNavigationRequest(
            target: WorktreeNavigationTarget(
                repositoryId: repositoryId,
                worktreeId: worktreeId,
                worktreePath: worktreePath, jobId: jobId
            )
        )
        sidebarState(for: .worktrees).visibility = .all
        selectTab(.worktrees)
    }

    func consumeWorktreeNavigation(_ requestId: UUID) {
        if pendingWorktreeNavigation?.id == requestId {
            pendingWorktreeNavigation = nil
        }
    }

    func failSessionNavigation(_ sessionId: String) {
        navigationError = L10nFormat("Session %@ could not be loaded.", sessionId)
        pendingSessionId = nil
        pendingTaskId = nil
        pendingSessionNavigationSource = nil
    }
}

@MainActor
final class AppTabSelectionState: ObservableObject {
    @Published fileprivate(set) var selectedTab: AppTab = .console
}

@MainActor
final class TabSidebarState: ObservableObject {
    let tab: AppTab
    @Published var visibility: NavigationSplitViewVisibility
    @Published private(set) var isSelected: Bool

    init(tab: AppTab, visibility: NavigationSplitViewVisibility = .all) {
        self.tab = tab
        self.visibility = visibility
        isSelected = tab == .console
    }

    var isVisible: Bool { visibility != .detailOnly }

    func toggle() {
        visibility = isVisible ? .detailOnly : .all
    }

    fileprivate func setSelected(_ selected: Bool) {
        guard isSelected != selected else { return }
        isSelected = selected
    }
}

struct WorktreeNavigationTarget: Equatable {
    let repositoryId: String?
    let worktreeId: String?
    let worktreePath: String?
    var jobId: String? = nil
    var fromSessionTab = false

    static func preferredRepositoryId(
        sessionRepositoryId: String?,
        loadedRepositoryId: String?
    ) -> String? {
        normalizedIdentifier(sessionRepositoryId) ?? normalizedIdentifier(loadedRepositoryId)
    }

    func matchingWorktree(in worktrees: [ManagedWorktree]) -> ManagedWorktree? {
        if let worktreeId,
           let exact = worktrees.first(where: { $0.worktreeId == worktreeId }) {
            return exact
        }
        guard let worktreePath else { return nil }
        let normalized = URL(fileURLWithPath: worktreePath).standardizedFileURL.path
        return worktrees.first {
            URL(fileURLWithPath: $0.path).standardizedFileURL.path == normalized
        }
    }

    private static func normalizedIdentifier(_ value: String?) -> String? {
        let normalized = value?.trimmingCharacters(in: .whitespacesAndNewlines)
        return normalized?.isEmpty == false ? normalized : nil
    }
}

struct WorktreeNavigationRequest: Equatable {
    let id: UUID
    let target: WorktreeNavigationTarget

    init(id: UUID = UUID(), target: WorktreeNavigationTarget) {
        self.id = id
        self.target = target
    }
}
