import AppKit
import SwiftUI
import CorptieConversation

struct MainSidebarConfiguration {
    let placeholder: String
    let identifier: String
    @Binding var text: String
    var submit: () -> Void = {}
    var primary: AnyView?
    var tools: AnyView?
    var searchLabel: String?
    var loadsDeviceProjects = false
}

@MainActor
final class SidebarReference {
    weak var controller: MainSidebarController?
    init(_ controller: MainSidebarController) { self.controller = controller }
}

private enum SidebarControllerKey: EnvironmentKey {
    static let defaultValue: SidebarReference? = nil
}

extension EnvironmentValues {
    var mainSidebarController: SidebarReference? {
        get { self[SidebarControllerKey.self] }
        set { self[SidebarControllerKey.self] = newValue }
    }

    @Entry var sidebarScrollInset: CGFloat = 0
}

@MainActor
final class SidebarPage {
    let tab: AppTab
    weak var owner: MainSidebarController?
    var configuration: MainSidebarConfiguration
    let host = NSHostingView(rootView: AnyView(EmptyView()))
    var pending: AnyView?

    init(tab: AppTab, configuration: MainSidebarConfiguration) {
        self.tab = tab
        self.configuration = configuration
        host.sizingOptions = []
        host.autoresizingMask = [.width, .height]
    }
}

@MainActor
final class MainSidebarController: NSViewController, ObservableObject {
    let slot = NSView()
    let search = NSTextField()
    private let pages = NSMapTable<NSString, SidebarPage>.strongToWeakObjects()
    private(set) var selected: AppTab = .console
    private var frameHost: NSHostingView<MainSidebarFrame>?

    override func loadView() {
        search.isBordered = false
        search.drawsBackground = false
        search.focusRingType = .none
        search.lineBreakMode = .byTruncatingTail
        search.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let host = NSHostingView(rootView: frameContent)
        host.sizingOptions = []
        frameHost = host
        view = host
    }

    override func viewDidLayout() {
        super.viewDidLayout()
        guard let content = view.window?.contentView,
              let button = view.window?.standardWindowButton(.zoomButton), !button.isHidden else { return }
        let frame = content.convert(button.bounds, from: button)
        let center = content.isFlipped ? frame.midY - content.bounds.minY : content.bounds.maxY - frame.midY
        guard frame.maxX > 0, center > 0, center <= MainWindowLayoutMetrics.titlebarHeight else { return }
        let controls = MainSidebar.WindowControls(inset: frame.maxX + 8, centerY: center)
        guard MainSidebar.shared.controls != controls else { return }
        DispatchQueue.main.async { [weak self] in
            guard self?.view.window != nil, MainSidebar.shared.controls != controls else { return }
            MainSidebar.shared.controls = controls
        }
    }

    private var active: SidebarPage? { pages.object(forKey: selected.rawValue as NSString) }
    private var frameContent: MainSidebarFrame {
        MainSidebarFrame(tab: selected, configuration: active?.configuration, search: search, slot: slot)
    }

    func select(_ tab: AppTab) {
        guard tab != selected else { return }
        if search.currentEditor() != nil { search.window?.makeFirstResponder(nil) }
        selected = tab
        display()
    }

    func register(_ page: SidebarPage, content: AnyView) {
        if page.owner !== self {
            page.owner?.unregister(page)
            page.owner = self
            pages.setObject(page, forKey: page.tab.rawValue as NSString)
        }
        page.pending = content
        if page === active { display() }
    }

    func unregister(_ page: SidebarPage) {
        let key = page.tab.rawValue as NSString
        page.owner = nil
        guard pages.object(forKey: key) === page else { return }
        pages.removeObject(forKey: key)
        if page.tab == selected { display() }
    }

    private func display() {
        let page = active
        if slot.subviews.first !== page?.host {
            slot.subviews.first?.removeFromSuperview()
        }
        if let page {
            if let content = page.pending {
                page.host.rootView = content
                page.pending = nil
            }
            if page.host.superview !== slot {
                page.host.frame = slot.bounds
                slot.addSubview(page.host)
            }
        }
        frameHost?.rootView = frameContent
    }
}

struct MainSidebarSlot: NSViewControllerRepresentable {
    let controller: MainSidebarController
    func makeNSViewController(context: Context) -> MainSidebarController { controller }
    func updateNSViewController(_ controller: MainSidebarController, context: Context) {}
}

private struct SidebarSource: NSViewRepresentable {
    @Environment(\.mainSidebarController) var reference
    let tab: AppTab
    let configuration: MainSidebarConfiguration
    let content: AnyView

    func makeCoordinator() -> SidebarPage { SidebarPage(tab: tab, configuration: configuration) }
    func makeNSView(context: Context) -> NSView { NSView() }
    func updateNSView(_ view: NSView, context: Context) {
        let page = context.coordinator
        page.configuration = configuration
        reference?.controller?.register(page, content: content)
    }
    static func dismantleNSView(_ view: NSView, coordinator: SidebarPage) {
        coordinator.owner?.unregister(coordinator)
    }
}

extension View {
    func mainSidebar<Content: View>(_ tab: AppTab, configuration: MainSidebarConfiguration,
                                    @ViewBuilder content: () -> Content) -> some View {
        background {
            SidebarSource(tab: tab, configuration: configuration, content: AnyView(content()
                .modifier(AppLanguageEnvironment())
                .scrollContentBackground(.hidden)
                .contentMargins(.bottom, MainWindowNavigationRail.clearance, for: .scrollContent)
                .environment(\.sidebarScrollInset, MainWindowNavigationRail.clearance)
                .modifier(ConversationSkinHost())))
                .frame(width: 0, height: 0)
        }
    }
}

private struct SidebarContentSlot: NSViewRepresentable {
    let slot: NSView
    func makeNSView(context: Context) -> NSView { slot }
    func updateNSView(_ view: NSView, context: Context) {}
}

private struct MainSidebarFrame: View {
    let tab: AppTab
    let configuration: MainSidebarConfiguration?
    let search: NSTextField
    let slot: NSView

    var body: some View {
        VStack(spacing: 0) {
            MainSidebarHeader(tab: tab, configuration: configuration, search: search)
            SidebarContentSlot(slot: slot)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .overlay(alignment: .bottom) {
                    MainWindowNavigationRail(selection: Binding(get: { tab }, set: {
                        AppTabRouter.shared.selectFromNavigationRail($0)
                    }), deviceFilter: ConsoleDeviceFilter(
                        directory: AppStateStore.shared.deviceProjects,
                        loadProjects: configuration?.loadsDeviceProjects ?? false
                    ))
                }
        }
        .ignoresSafeArea(.container, edges: .top)
        .modifier(ConversationSkinHost())
    }
}

private struct DesktopAccountButton: View {
    @ObservedObject private var cloud = CloudRemoteAccessController.shared

    var body: some View {
        Button { AppTabRouter.shared.openAccount() } label: {
            AccountIdentityLabel(signedIn: cloud.signedIn, style: .desktopWorkbench, needsLogin: cloud.needsLogin,
                                 recovery: cloud.accountState.recovery)
                .frame(minHeight: 32).contentShape(Rectangle())
        }
        .buttonStyle(.corptieContainer)
        .accessibilityIdentifier("project-outline-account")
        .accessibilityHint(L10n("打开我的账号"))
        .help(L10n("我的账号"))
    }
}

struct MainSidebarHeader: View {
    @ObservedObject private var sidebar = MainSidebar.shared
    let tab: AppTab
    let configuration: MainSidebarConfiguration?
    let search: NSTextField

    @State private var searching = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var showsSearch: Bool {
        searching || !(configuration?.text ?? "").isEmpty
    }

    private func closeSearch() {
        configuration?.text = ""
        search.window?.makeFirstResponder(nil)
        searching = false
    }

    var body: some View {
        VStack(spacing: MainWindowPageLayoutMetrics.sidebarHeaderRowSpacing) {
            HStack(spacing: 3) {
                if tab == .console {
                    Spacer(minLength: 0)
                    Button {
                        if showsSearch { closeSearch() } else { searching = true }
                    } label: {
                        if showsSearch {
                            Image(systemName: "xmark")
                                .font(.system(size: 12, weight: .light))
                                .foregroundStyle(Color(nsColor: WorkbenchStyle.sidebarControlTint))
                                .frame(width: 28, height: 28).contentShape(Rectangle())
                        } else {
                            ConsoleToolbarGlyph.search
                        }
                    }
                    .buttonStyle(.corptieInline)
                    .keyboardShortcut("f", modifiers: .command)
                    .accessibilityIdentifier("project-outline-search-toggle")
                    .accessibilityLabel(showsSearch ? L10n("关闭搜索") : L10n("搜索项目和会话记录"))
                    configuration?.tools?.fixedSize().frame(width: 32)
                } else {
                    Text(tab.title).font(WorkbenchTypography.font(for: .conversationTitle))
                        .lineLimit(1).minimumScaleFactor(0.8).accessibilityAddTraits(.isHeader)
                    Spacer(minLength: 0)
                    configuration?.primary
                }
            }
            .padding(.leading, sidebar.controls.inset + MainSidebarHeading.toggleInset)
            .padding(.trailing, tab == .console ? 16 : 6)
            .frame(height: MainWindowLayoutMetrics.titlebarHeight)
            .offset(y: sidebar.controls.centerY - MainWindowLayoutMetrics.titlebarHeight / 2)
            // Only the moving titlebar controls share space with the fixed window controls.
            .opacity(sidebar.animationTarget == nil ? 1 : 0)
            .allowsHitTesting(sidebar.animationTarget == nil)
            .animation(reduceMotion || sidebar.animationTarget != nil ? nil : .easeOut(duration: 0.10),
                       value: sidebar.animationTarget)
            if tab == .console {
                HStack(spacing: 0) {
                    DesktopAccountButton()
                    Spacer(minLength: 8)
                    configuration?.primary?.fixedSize()
                }
                .frame(height: 50)
                .padding(.horizontal, 16)
                Divider().padding(.horizontal, 16)
            }
            if tab != .console || showsSearch {
                toolbar.transition(.opacity.combined(with: .offset(y: 3)))
            }
        }
        .padding(.bottom, tab == .console && !showsSearch ? 0 : 6)
        .animation(reduceMotion ? nil : SidebarMotion.search, value: showsSearch)
    }

    private var cancelSearchAction: (() -> Void)? {
        guard tab == .console else { return nil }
        return { closeSearch() }
    }

    var toolbar: some View {
        HStack(spacing: 4) {
            HStack(spacing: 4) {
                if tab == .console {
                    ConsoleToolbarGlyph.search
                        .onTapGesture { search.window?.makeFirstResponder(search) }
                        .accessibilityHidden(true)
                } else {
                    Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                }
                SidebarEditor(field: search, configuration: configuration,
                              cancel: cancelSearchAction)
                    .onAppear {
                        if tab == .console && searching {
                            DispatchQueue.main.async { search.window?.makeFirstResponder(search) }
                        }
                    }
                    .frame(minWidth: 0, maxWidth: .infinity)
                if let configuration, !configuration.text.isEmpty {
                    Button {
                        configuration.text = ""
                        search.window?.makeFirstResponder(search)
                    } label: { Image(systemName: "xmark.circle.fill") }
                    .buttonStyle(.corptieShaped).accessibilityLabel(L10n("Clear search"))
                }
            }
            .padding(.leading, tab == .console ? 0 : 7)
            .padding(.trailing, 7)
            .frame(height: tab == .console ? MainWindowPageLayoutMetrics.sidebarActionHeight
                                           : MainWindowPageLayoutMetrics.headerPrimaryRowHeight)
            .background {
                RoundedRectangle(cornerRadius: 8).fill(Color(nsColor: .quaternaryLabelColor).opacity(0.4))
            }
            if tab != .console { configuration?.tools }
        }
        .platformProjectOutlineToolbarDensity(.titlebar)
        .frame(height: tab == .console ? MainWindowPageLayoutMetrics.sidebarActionHeight
                                       : MainWindowPageLayoutMetrics.headerPrimaryRowHeight)
        .padding(.horizontal, 10)
    }
}

private struct SidebarEditor: NSViewRepresentable {
    let field: NSTextField
    let configuration: MainSidebarConfiguration?

    var cancel: (() -> Void)?

    func makeCoordinator() -> Coordinator { Coordinator() }
    func makeNSView(context: Context) -> NSTextField {
        field.delegate = context.coordinator
        return field
    }
    func updateNSView(_ field: NSTextField, context: Context) {
        context.coordinator.configuration = configuration
        context.coordinator.cancel = cancel
        field.isEnabled = configuration != nil
        field.placeholderString = configuration?.placeholder
        field.setAccessibilityIdentifier(configuration?.identifier)
        field.setAccessibilityLabel(configuration?.searchLabel ?? configuration?.placeholder)
        let value = configuration?.text ?? ""
        if field.stringValue != value, (field.currentEditor() as? NSTextView)?.hasMarkedText() != true {
            field.stringValue = value
        }
    }
    func sizeThatFits(_ proposal: ProposedViewSize, nsView: NSTextField, context: Context) -> CGSize? {
        CGSize(width: proposal.width ?? 80, height: nsView.intrinsicContentSize.height)
    }

    final class Coordinator: NSObject, NSTextFieldDelegate {
        var configuration: MainSidebarConfiguration?
        var cancel: (() -> Void)?
        func controlTextDidChange(_ notification: Notification) {
            guard let field = notification.object as? NSTextField,
                  (field.currentEditor() as? NSTextView)?.hasMarkedText() != true else { return }
            configuration?.text = field.stringValue
        }
        func control(_ control: NSControl, textView: NSTextView, doCommandBy selector: Selector) -> Bool {
            if selector == #selector(NSResponder.insertNewline(_:)) {
                configuration?.submit()
                return true
            }
            if selector == #selector(NSResponder.cancelOperation(_:)) {
                if let cancel { cancel(); return true }
                configuration?.text = ""
                control.window?.makeFirstResponder(nil)
                return true
            }
            return false
        }
    }
}
