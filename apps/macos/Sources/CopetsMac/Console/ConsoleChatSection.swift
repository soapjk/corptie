import SwiftUI
import CorptieClientCore
import CorptieConversation

/// One source-list section for both navigation modes, including empty BOT groups.
@MainActor enum ConsoleChatSection {
    static let rowHeight: CGFloat = 26

    static func group(id: String, header: AnyView, rows: [SessionRowModel],
                      expanded: Bool, expansionChanged: @escaping (Bool) -> Void,
                      searching: Bool = false) -> ConsoleNativeOutlineGroup<ConsoleNativeOutlineEntry> {
        let entries = rows.map { ConsoleNativeOutlineEntry.session($0) }
        return .init(id: id, header: header, rows: entries, isExpanded: expanded && !entries.isEmpty,
            isSection: entries.isEmpty, usesSectionStyle: false, allowsCollapse: !searching, showsDisclosureIndicator: false,
            expansionChanged: expansionChanged, structureRevision: entries.count, isChatGroup: true,
            rowHeight: { $0.cardRowHeight ?? Self.rowHeight }, headerHeight: ProjectOutlineMetrics.groupHeaderHeight)
    }

    static func header(state: AppStateStore = .shared, key: BotChatKey, firstID: String?, count: Int, expanded: Bool, canCreate: Bool,
                       hasUnread: Bool = false, isProcessing: Bool = false, isActive: Bool = true,
                       toggle: (() -> Void)?, create: @escaping (String) -> Void) -> some View {
        let local = key.workspace == nil ? key.roleID.flatMap { state.agent($0) } : nil
        let directory = state.deviceProjects
        let remote = directory.role(key)
        let device = key.workspace.flatMap { directory.creationHost($0.key)?.titleDevice }
        let title = local?.name ?? remote?.name ?? key.roleID ?? L10n("未绑定 BOT")
        let action: (() -> Void)?
        if canCreate, let id = key.scopedRoleID, (local?.status ?? remote?.status) == "available",
           directory.allowsCreation(on: key.workspace?.key ?? DesktopProjectDirectory.localID) {
            action = { create(id) }
        } else {
            action = nil
        }
        return OutlineGroupHeader(botTitle: title, expanded: expanded, count: count,
                                  toggle: toggle, create: action) {
            if let id = key.roleID {
                RoleAvatarPicture(roleID: id, path: local?.avatarPath ?? remote?.avatarReference, animates: false)
                    .clipShape(Circle())
            } else {
                ChatGroupIcon()
            }
        } status: {
            HStack(spacing: 5) {
                if let device { ProjectTitleDeviceBadge(device) }
                ConsoleGroupStatusIndicators(isExpanded: expanded, isProcessing: isProcessing,
                                             hasUnread: hasUnread, isActive: isActive)
            }
            .padding(.leading, device != nil || (!expanded && (isProcessing || hasUnread)) ? 5 : 0)
        }
        .font(.system(size: 13, weight: expanded && firstID != nil ? .semibold : .medium))
    }
}

extension View {
    /// Center the guide under the group icon outside the selectable card.
    func outlineGroupChild() -> some View {
        HStack(spacing: 0) {
            Divider().frame(width: ProjectOutlineMetrics.headerIconSize)
            self
        }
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
