import SwiftUI
import CorptieClientCore
import CorptieConversation
import CorptieClientCore

/// One source-list section for both navigation modes, including empty and reveal rows.
@MainActor enum ConsoleChatSection {
    static let rowHeight: CGFloat = 26
    static let headerHeight: CGFloat = 24

    static func group(id: String, header: AnyView, rows: [SessionRowModel], showsAll: Bool,
                      expanded: Bool, expansionChanged: @escaping (Bool) -> Void,
                      searching: Bool = false, totalCount: Int? = nil) -> ConsoleNativeOutlineGroup<ConsoleNativeOutlineEntry> {
        let total = totalCount ?? rows.count
        let count = ConsoleChatPreviewPolicy.visibleCount(total: total, showsAll: showsAll || searching)
        var entries = rows.prefix(count).map { ConsoleNativeOutlineEntry.session($0) }
        if !searching, total > ConsoleChatPreviewPolicy.limit { entries.append(.moreChats(id)) }
        return .init(id: id, header: header, rows: entries, isExpanded: expanded && total > 0,
            isSection: total == 0, usesSectionStyle: true, allowsCollapse: !searching, showsDisclosureIndicator: false,
            expansionChanged: expansionChanged,
            structureRevision: entries.count, chatPreviewExpanded: showsAll,
            rowHeight: { $0.cardRowHeight ?? Self.rowHeight }, headerHeight: Self.headerHeight)
    }

    static func header(key: BotChatKey, firstID: String?, expanded: Bool, canCreate: Bool,
                       toggle: @escaping () -> Void, create: @escaping (String) -> Void) -> some View {
        let state = AppStateStore.shared
        let local = key.workspace == nil ? key.roleID.flatMap { state.agent($0) } : nil
        let device = firstID.flatMap { state.deviceProjects.titleDevice(for: $0)?.name }
        let name = local?.name ?? key.roleID ?? L10n("未绑定 BOT")
        let title = device.map { name + " · " + $0 } ?? name
        let action: (() -> Void)?
        if canCreate, let local, local.status == "available" {
            action = { create(local.roleId) }
        } else {
            action = nil
        }
        return BotChatHeader(title: title, expanded: expanded, hasChats: firstID != nil,
            toggle: toggle, create: action)
            .font(.system(size: 12, weight: .medium))
            .help(title)
    }
}

struct ConsoleChatPreviewButton: View {
    let showsAll: Bool
    let toggle: () -> Void
    var body: some View {
        Button(action: toggle) {
            HStack(spacing: 6) {
                Text(L10n(showsAll ? "收起" : "展示更多"))
                ConsoleDisclosureChevron(isExpanded: showsAll, pointsDown: true)
            }
            .padding(.leading, 34)
        }
            .font(.system(size: 12, weight: .regular))
            .foregroundStyle(.secondary)
            .buttonStyle(.corptieInline)
            .accessibilityIdentifier("console.chat.show-more")
    }
}

/// Shared row wrapper so neither navigation mode adds a separate List inset.
struct ConsoleSidebarSessionRow<MenuContent: View>: View {
    let row: SessionRowModel
    var runningChildren = 0
    var task: CorptieWorkerSession? = nil
    var projectName: ClientProjectTitle? = nil
    let isActive: Bool
    let isSelected: Bool
    let select: (TaskSession) -> Void
    @ViewBuilder var menuContent: (TaskSession, Binding<Bool>) -> MenuContent
    var body: some View {
        ConsoleSessionRow(isSelected: isSelected, runningChildren: runningChildren, task: task, projectName: projectName, showsHoverFeedback: false, isActive: isActive,
            row: row, selectionRequested: select, menuContent: menuContent)
            .consoleOutlineRowSurface(isSelected: isSelected, leadingInset: ConsoleSessionItemLayout.compactLeadingInset,
                nativeRowHeight: ConsoleSessionItemLayout.resolve(kind: row.session.resolvedSessionKind, showsProject: projectName != nil, discussionBranch: row.session.external?.workspace?.branchName).height)
    }
}
