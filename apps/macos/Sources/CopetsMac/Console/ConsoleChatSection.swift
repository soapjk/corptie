import SwiftUI
import CorptieConversation
import CorptieClientCore

/// One source-list section for both navigation modes, including empty and reveal rows.
@MainActor enum ConsoleChatSection {
    static let rowHeight: CGFloat = 26
    static let headerHeight: CGFloat = 24

    static func group(header: AnyView, rows: [SessionRowModel], showsAll: Bool,
                      searching: Bool = false, totalCount: Int? = nil) -> ConsoleNativeOutlineGroup<ConsoleNativeOutlineEntry> {
        let total = totalCount ?? rows.count
        let count = ConsoleChatPreviewPolicy.visibleCount(total: total, showsAll: showsAll || searching)
        var entries = rows.prefix(count).map { ConsoleNativeOutlineEntry.session($0) }
        if entries.isEmpty { entries = [.empty("assistant-empty", L10n("No Chats"))] }
        if !searching, total > 5 { entries.append(.moreChats) }
        return .init(id: "assistant", header: header, rows: entries, isExpanded: true,
            usesSectionStyle: true, allowsCollapse: false, showsDisclosureIndicator: false,
            structureRevision: entries.count, chatPreviewExpanded: showsAll,
            rowHeight: { $0.cardRowHeight ?? Self.rowHeight }, headerHeight: Self.headerHeight)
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
