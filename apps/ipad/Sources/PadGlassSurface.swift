import SwiftUI
import CorptieClientCore
import CorptieConversation

/// Observe live width only at the outline and the window's bottom bar. The
/// pages, device projections and navigation state don't depend on the drag.
struct PadWorkspaceColumnFrame: ViewModifier {
    let layout: PadWorkspaceLayoutPolicy.Columns?
    let width: PadWorkspaceColumnWidth

    func body(content: Content) -> some View {
        content.frame(width: layout.map { width.width(in: $0) })
    }
}

struct PadWorkspaceDivider: View {
    let layout: PadWorkspaceLayoutPolicy.Columns
    let width: PadWorkspaceColumnWidth
    @GestureState private var touchY: CGFloat?
    @FocusState private var focused: Bool
    @Environment(\.layoutDirection) private var direction

    var body: some View {
        Divider()
            .frame(width: 1)
            .overlay {
                if layout.maximumListWidth > PadWorkspaceLayoutPolicy.outlineWidth {
                    GeometryReader { proxy in
                        handle(height: proxy.size.height)
                            .gesture(drag(in: proxy))
                    }
                    .frame(width: 44)
                    .focusable()
                    .focused($focused)
                    .focusEffectDisabled()
                    .onKeyPress(.leftArrow) { move(-8); return .handled }
                    .onKeyPress(.rightArrow) { move(8); return .handled }
                    .accessibilityElement(children: .ignore)
                    .accessibilityIdentifier("workbench-column-divider")
                    .accessibilityLabel("调整导航栏宽度")
                    .accessibilityValue(Text(verbatim: "\(Int(width.width(in: layout))) pt"))
                    .accessibilityAdjustableAction { change in
                        width.resize(by: change == .increment ? 8 : -8, in: layout, commit: true)
                    }
                    .onChange(of: touchY) { _, y in if y == nil { width.cancel() } }
                    .onDisappear { width.cancel() }
                }
            }
            .zIndex(1)
    }

    private func handle(height: CGFloat) -> some View {
        let active = touchY != nil
        let y = min(max(touchY ?? height / 2, 44), height - 44)
        return ZStack {
            // Only the grip needs the full 44 pt hit area. Leave the adjacent
            // toolbar buttons, row actions and the device selector reachable.
            Color.clear.frame(width: 22).contentShape(Rectangle())
            Capsule()
                .fill(Color.primary.opacity(active || focused ? 0.8 : 0.32))
                .frame(width: active ? 4 : 3, height: active ? 34 : 28)
                .frame(width: 20, height: 84)
                .background {
                    if active {
                        Capsule().fill(WorkbenchCanvasSurface.defaultColor)
                            .overlay { Capsule().strokeBorder(.primary.opacity(0.22), lineWidth: 1) }
                    }
                }
                .frame(width: 44).contentShape(Rectangle())
                .offset(y: y - height / 2)
        }
    }

    private func drag(in proxy: GeometryProxy) -> some Gesture {
        // Measuring translation in the window avoids feeding the moving
        // divider's own offset back into the gesture.
        DragGesture(minimumDistance: 0, coordinateSpace: .global)
            .updating($touchY) { event, y, _ in
                if y == nil { y = event.startLocation.y - proxy.frame(in: .global).minY }
            }
            .onChanged { move($0.translation.width, commit: false) }
            .onEnded { move($0.translation.width) }
    }

    private func move(_ dx: CGFloat, commit: Bool = true) {
        width.resize(by: direction == .rightToLeft ? -dx : dx, in: layout, commit: commit)
    }
}

/// The project toolbar owns this row and reserves its full height, including
/// wrapped status text at accessibility sizes.
struct PadOfflineConnectionRow: View {
    let restoring: Bool
    let readOnly: Bool
    let connect: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            if restoring {
                ProgressView().controlSize(.small).accessibilityHidden(true)
                Text("正在恢复上次连接…")
                    .accessibilityIdentifier("workspace-restoring")
            } else {
                if readOnly {
                    Label("离线只读", systemImage: "wifi.slash")
                        .accessibilityIdentifier("workspace-read-only")
                    Spacer(minLength: 0)
                }
                Button("连接设备", action: connect)
                    .buttonStyle(.corptieActionRow)
                    .accessibilityIdentifier("workspace-connect")
            }
        }
        .font(.subheadline)
        .foregroundStyle(.secondary)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
    }
}

/// Keep the device control outside the tab selection and its accessibility group.
/// Keep the tabs' footprint during restore so the device button never moves.
struct PadBottomControls<DeviceButton: View>: View {
    var tabs: PadBottomTabBar
    @ViewBuilder let deviceButton: () -> DeviceButton

    var body: some View {
        let phone = tabs.isPhone
        PlatformNavigationGlassContainer {
            HStack(spacing: 10) {
                tabs
                deviceButton()
            }
        }
        // At 294 pt this leaves five 44 pt targets plus the capsule's padding.
        .padding(.horizontal, phone ? 16 : 6)
        .padding(.vertical, phone ? 0 : PadBottomTabBar.tabletVerticalPadding)
    }
}

struct PadBottomTabBar: View {
    static let phoneHeight: CGFloat = 60
    static let phoneTopPadding: CGFloat = 4
    static let tabletHeight: CGFloat = 48
    static let tabletVerticalPadding: CGFloat = 8
    static func phoneInset(safeArea: CGFloat) -> CGFloat {
        phoneHeight + phoneTopPadding + phoneBottomPadding(safeArea: safeArea)
    }
    static func phoneBottomPadding(safeArea: CGFloat) -> CGFloat {
        safeArea == 0 ? 4 : -PadPhoneNavigationLayout.bottomOverlap(safeArea: safeArea)
    }

    @Binding var selection: PadTab
    let tabs: [PadTab]
    let isPhone: Bool
    var showsTabs = true
    @Namespace private var highlight
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let selected = isPhone && !tabs.contains(selection) ? PadTab.workspace : selection
        HStack(spacing: 0) {
            ForEach(tabs) { tab in
                Button {
                    if selection != tab { selection = tab }
                } label: {
                    VStack(spacing: 3) {
                        Image(systemName: tab.symbol)
                            .font(.system(size: isPhone ? 19 : 17, weight: .medium))
                            .frame(height: 23)
                        if isPhone {
                            Text(tab.title)
                                .font(.system(size: 10, weight: .medium))
                                .lineLimit(1).minimumScaleFactor(0.8)
                        }
                    }
                    .foregroundStyle(tab == selected ? Color.primary : .secondary)
                    .frame(minWidth: isPhone ? 0 : 44, maxWidth: .infinity, maxHeight: .infinity)
                    .background {
                        if tab == selected {
                            PlatformTabSelectionIndicator(namespace: highlight)
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.corptieContainer)
                .help(tab.title)
                .accessibilityLabel(tab.title)
                .accessibilityAddTraits(tab == selected ? .isSelected : [])
                .accessibilityIdentifier(!isPhone && tab == .settings ? "navigation-settings" : "tab-\(tab.rawValue)")
            }
        }
        .animation(reduceMotion ? nil : .snappy(duration: 0.22), value: selected)
        .padding(isPhone ? 4 : 2)
        .frame(maxWidth: isPhone ? .infinity : CGFloat(tabs.count) * 64)
        .frame(height: isPhone ? Self.phoneHeight : Self.tabletHeight)
        .padGlassSurface(in: Capsule())
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.isTabBar)
        .accessibilityIdentifier(isPhone ? "phone-tab-bar" : "tablet-tab-bar")
        .disabled(!showsTabs)
        .opacity(showsTabs ? 1 : 0)
        .allowsHitTesting(showsTabs)
        .accessibilityHidden(!showsTabs)
    }
}

struct PadBottomBarInset: View {
    let isPhone: Bool
    let bottomSafeArea: CGFloat
    let keyboardVisible: Bool

    var body: some View {
        let phoneHeight = PadBottomTabBar.phoneInset(safeArea: bottomSafeArea)
        let tabletHeight = PadBottomTabBar.tabletHeight + 2 * PadBottomTabBar.tabletVerticalPadding
        Color.clear.frame(height: isPhone ? (keyboardVisible ? 0 : phoneHeight) : tabletHeight)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }
}

/// Telegram iOS uses the closest supported body size, then rounds each
/// chat-list font down independently. The navigation bar stays at 17/13.
struct PadPhoneTypography {
    static let navigationTitle = Font.system(size: 17, weight: .semibold).monospacedDigit()
    static let navigationSubtitle = Font.system(size: 13)
    let bodySize: CGFloat

    init(_ size: DynamicTypeSize) {
        switch size {
        case .xSmall: bodySize = 14
        case .small: bodySize = 15
        case .medium: bodySize = 16
        case .large: bodySize = 17
        // 21 pt is equidistant from 19 and 23. The smaller size wins.
        case .xLarge, .xxLarge: bodySize = 19
        case .xxxLarge: bodySize = 23
        default: bodySize = 26
        }
    }

    var titleSize: CGFloat { floor(bodySize * 16 / 17) }
    var previewSize: CGFloat { floor(bodySize * 15 / 17) }
    var dateSize: CGFloat { floor(bodySize * 14 / 17) }
    var title: Font { .system(size: titleSize, weight: .semibold) }
    var preview: Font { .system(size: previewSize) }
    var date: Font { .system(size: dateSize) }

    static func message(_ role: ConversationSurfaceRole, isPhone: Bool, size: DynamicTypeSize) -> ConversationTypography {
        isPhone ? .chat(bodySize: Self(size).bodySize) : ConversationSkin.defaultSessionSkin.typography(for: role)
    }
}

enum PadOutlineMetrics {
    /// The group header and its rows share the same avatar axis.
    struct GroupColumn {
        let phone: Bool
        var headerLeading: CGFloat { phone ? 9 : 7 }
        var avatarSize: CGFloat { phone ? 31 : 26 }
        let lineWidth: CGFloat = 1
        private var inset: CGFloat { (avatarSize - lineWidth) / 2 }
        var lineLeading: CGFloat { headerLeading + inset }
        // The iPad selection starts at the trailing edge of the avatar.
        var spacing: CGFloat { phone ? 5 : inset - tabletCardInset }
        var width: CGFloat { lineLeading + lineWidth + spacing }
    }

    static let tabletCardInset: CGFloat = 2
    static let tabletTextInset: CGFloat = 10
    static let projectTitle = Font.subheadline.weight(.medium)
    static let sessionTitle = Font.subheadline
    static let avatarSize: CGFloat = 24
    static let groupSpacing: CGFloat = 8
    static let minimumHeight: CGFloat = 44

    static func projectColor(_ scheme: ColorScheme) -> Color {
        .primary.opacity(scheme == .dark ? 0.88 : 0.78)
    }

    static func sessionColor(_ scheme: ColorScheme) -> Color {
        .primary.opacity(scheme == .dark ? 0.82 : 0.70)
    }
}

/// Keep the disclosure and its context menu out of the two action hit areas.
struct PadBotSectionHeader: View {
    let expanded: Bool
    let searching: Bool
    let hasUnread: () -> Bool
    let canCollapse: () -> Bool
    let toggle: () -> Void
    let collapse: () -> Void
    let create: () -> Void
    let canCreateChat: () -> Bool
    let createChat: () -> Void

    var body: some View {
        HStack(spacing: 0) {
            disclosure
            WorkbenchBotActions(edge: 44, canCollapse: !searching && expanded && canCollapse(),
                                collapse: collapse, create: create)
        }
    }

    private var disclosure: some View {
        Button(action: toggle) {
            HStack(spacing: 5) {
                Text("BOT").font(.subheadline.weight(.semibold))
                Image(systemName: expanded || searching ? "chevron.down" : "chevron.right")
                    .font(.caption2.weight(.bold))
                if !expanded && !searching && hasUnread() { UnreadSessionDot(color: .blue) }
            }
            .foregroundStyle(.secondary)
            .padding(.leading, 8)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(ProjectOutlineRowButtonStyle())
        .projectOutlineRowFeedback(selected: false)
        .accessibilityLabel("BOT")
        .accessibilityValue(expanded || searching ? PadL10n("已展开") : PadL10n("已折叠"))
        .accessibilityIdentifier("outline-chat-header")
        .contextMenu {
            Button(action: createChat) { Label("新建 Chat", systemImage: "plus.bubble") }
                .disabled(!canCreateChat())
                .accessibilityIdentifier("outline-create-chat")
        }
    }
}

/// Read the notification index here so a badge change only invalidates the bell.
struct PadOutlineNotificationButton: View {
    let isPhone: Bool
    let hasUnread: () -> Bool
    var hasProgress: () -> Bool = { false }
    let open: () -> Void

    var body: some View {
        let unread = hasUnread()
        let running = !unread && hasProgress()
        Button(action: open) {
            if isPhone {
                Image(systemName: "bell").frame(width: 44, height: 44).contentShape(Rectangle())
            } else {
                WorkbenchActionGlyph.bell
                    .frame(maxWidth: .infinity, maxHeight: .infinity).contentShape(Rectangle())
            }
        }
        .overlay(alignment: .topTrailing) {
            if unread {
                UnreadSessionDot(label: PadL10n("有未读通知"))
                    .padding(3).accessibilityHidden(true).allowsHitTesting(false)
            } else if running {
                Image(systemName: "clock.fill").font(.caption2)
                    .padding(3).accessibilityHidden(true).allowsHitTesting(false)
            }
        }
        .accessibilityLabel("通知")
        .accessibilityValue(unread ? PadL10n("有未读通知") : running ? PadL10n("进行中") : "")
        .accessibilityIdentifier("outline-notifications")
    }
}

struct PadPhoneChildProgress: View {
    let hierarchy: TaskHierarchySummary?
    let count: Int
    let isActive: Bool
    var compact = false

    var warning: String? {
        guard let hierarchy else { return nil }
        if let batch = hierarchy.reclamationBatch, batch.total > batch.completed {
            return hierarchy.disclosureSummary()
        }
        return (hierarchy.decisionChildCount ?? 0) > 0 ? hierarchy.disclosureSummary() : nil
    }

    var progress: String? { count > 0 ? "\(hierarchy?.completedChildCount ?? 0)/\(count)" : nil }

    var body: some View {
        HStack(spacing: 5) {
            if let warning {
                Text(warning).foregroundStyle(.orange)
            } else {
                if (hierarchy?.runningChildCount ?? 0) > 0 {
                    TaskActivityIndicator(activity: .processing, isActive: isActive, runningColor: .green)
                        .accessibilityHidden(true)
                }
                if !compact { Text("子会话") }
                if let progress { Text(progress) }
            }
        }
        .monospacedDigit()
    }
}

/// Keep content insets inside the primary button and all feedback outside it.
struct PadSessionListRow: ViewModifier {
    static let titleInset = TaskActivityIndicator.size + ProjectOutlineMetrics.rowSpacing
    static let avatarSize: CGFloat = 38
    static let phoneGroupInset: CGFloat = 16
    let grouped: Bool
    let selected: Bool
    let showsSeparator: Bool
    var tablet = false
    var branch: PadSessionBranch?
    var depth: Int { branch?.depth ?? 0 }
    var showsProjectAvatar = false
    var nextDepth: Int?
    @Environment(\.pixelLength) private var pixelLength

    var phoneGroup: Bool { grouped && !tablet }

    private func leadingInset(for depth: Int) -> CGFloat {
        let nesting = CGFloat(min(depth, PadSessionBranch.maximumIndent)) * (tablet ? 14 : 16)
        if grouped { return (tablet ? PadOutlineMetrics.tabletTextInset : Self.phoneGroupInset) + nesting }
        return ProjectOutlineMetrics.rowSpacing + nesting
    }

    private var separatorInset: CGFloat {
        if grouped { return leadingInset(for: nextDepth ?? depth) }
        return titleLeadingInset(card: false)
    }

    func titleLeadingInset(card: Bool) -> CGFloat {
        let inset = leadingInset(for: depth)
        if grouped || card { return inset }
        return inset + (showsProjectAvatar ? Self.avatarSize + ProjectOutlineMetrics.rowSpacing : Self.titleInset)
    }

    func label<Label: View>(@ViewBuilder _ content: () -> Label) -> some View {
        content()
            .padding(.leading, leadingInset(for: depth))
            .padding(.trailing, ProjectOutlineMetrics.rowSpacing)
            .frame(maxWidth: .infinity, minHeight: PadOutlineMetrics.minimumHeight, alignment: .leading)
            .contentShape(Rectangle())
    }

    /// Keep the title independent of the width of the child-session controls.
    func heading<Time: View>(_ title: String, dynamicTypeSize: DynamicTypeSize, @ViewBuilder time: () -> Time) -> some View {
        let fonts = PadPhoneTypography(dynamicTypeSize)
        return HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(title)
                .font(tablet ? .subheadline.weight(selected ? .semibold : .regular)
                             : .system(size: fonts.previewSize, weight: .medium))
                .multilineTextAlignment(.leading).lineLimit(!tablet && dynamicTypeSize.isAccessibilitySize ? 2 : 1)
            Spacer(minLength: 0)
            time().font(.caption).layoutPriority(1)
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    func groupedContent<Time: View, Status: View, Actions: View>(
        _ title: String, dynamicTypeSize: DynamicTypeSize,
        @ViewBuilder time: () -> Time,
        @ViewBuilder status: () -> Status,
        @ViewBuilder actions: () -> Actions
    ) -> some View {
        let largeText = dynamicTypeSize.isAccessibilitySize
        let metadata = largeText ? AnyLayout(VStackLayout(alignment: .trailing, spacing: 0))
                                 : AnyLayout(HStackLayout(spacing: 6))
        return VStack(alignment: .leading, spacing: 3) {
            heading(title, dynamicTypeSize: dynamicTypeSize, time: time)

            metadata {
                status()
                    .font(tablet ? .caption : .footnote)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
                actions().font(.caption)
            }
        }
        .padding(.vertical, 5)
        .frame(minHeight: tablet ? 48 : 55)
        .padding(.leading, leadingInset(for: depth))
        .padding(.trailing, tablet ? 12 : Self.phoneGroupInset)
    }

    @ViewBuilder private func feedback(_ content: Content) -> some View {
        if tablet {
            content.projectOutlineSessionFeedback(selected: selected, inset: PadOutlineMetrics.tabletCardInset)
        } else {
            content.projectOutlineRowFeedback(selected: selected)
        }
    }

    func body(content: Content) -> some View {
        feedback(content)
            .overlay(alignment: .topLeading) {
                if grouped, let branch {
                    PadBranchGuide(branch: branch, step: tablet ? 14 : 16)
                        .stroke(.primary.opacity(0.24), lineWidth: 1)
                        .padding(.leading, leadingInset(for: 0) + 2)
                        .allowsHitTesting(false).accessibilityHidden(true)
                }
            }
            .overlay(alignment: .bottom) {
                if showsSeparator && !(tablet && selected) {
                    Rectangle()
                        .fill(.primary.opacity(phoneGroup ? 0.11 : 0.15))
                        .frame(height: pixelLength)
                        .padding(.leading, separatorInset)
                        .padding(.trailing, phoneGroup ? Self.phoneGroupInset : 0)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }
            }
    }
}

/// Draw into the native row's proposed bounds, including Dynamic Type.
private struct PadBranchGuide: Shape {
    let branch: PadSessionBranch
    let step: CGFloat

    func path(in rect: CGRect) -> Path {
        var path = Path()
        let indent = min(branch.depth, PadSessionBranch.maximumIndent)
        for level in 0..<indent {
            let x = rect.minX + CGFloat(level) * step
            if branch.continues(at: level) {
                path.move(to: CGPoint(x: x, y: rect.minY))
                path.addLine(to: CGPoint(x: x, y: rect.maxY))
            }
            if level + 1 == indent {
                path.move(to: CGPoint(x: x, y: rect.minY))
                path.addLine(to: CGPoint(x: x, y: rect.midY - 5))
                path.addQuadCurve(to: CGPoint(x: x + 5, y: rect.midY), control: CGPoint(x: x, y: rect.midY))
                path.addLine(to: CGPoint(x: x + step - 6, y: rect.midY))
            }
        }
        return path
    }
}

extension View {
    func padGroupGuide(phone: Bool, last: Bool = true) -> some View {
        let column = PadOutlineMetrics.GroupColumn(phone: phone)
        return HStack(spacing: column.spacing) {
            Rectangle().fill(.primary.opacity(0.20))
                .frame(width: column.lineWidth)
                .padding(.leading, column.lineLeading)
                .padding(.bottom, last ? 8 : 0)
                .allowsHitTesting(false).accessibilityHidden(true)
            self
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    func padGroupMoreButton(phone: Bool) -> some View {
        // Balance the guide column to keep the phone label centered in the card.
        padding(phone ? .trailing : .leading,
                phone ? PadOutlineMetrics.GroupColumn(phone: true).width : PadOutlineMetrics.tabletTextInset)
            .padGroupGuide(phone: phone)
    }
}

/// Mobile surfaces target the latest iOS/iPadOS and use native system APIs.
extension View {
    /// Apply to each page *inside* the compact workspace's NavigationStack.
    /// Keep a single system background during a compact page transition.
    @ViewBuilder
    func padWorkspaceNavigationBackground() -> some View {
        #if os(iOS)
        containerBackground(.clear, for: .navigation)
        #else
        self
        #endif
    }

    @ViewBuilder
    func padGlassSurface<S: Shape>(
        in shape: S,
        tint: Color? = nil,
        interactive: Bool = false,
        fallbackUsesMaterial: Bool = true,
        variant: PlatformGlassVariant = .regular
    ) -> some View {
        platformGlassSurface(in: shape, tint: tint, interactive: interactive,
                             fallbackUsesMaterial: fallbackUsesMaterial, variant: variant)
    }
}
