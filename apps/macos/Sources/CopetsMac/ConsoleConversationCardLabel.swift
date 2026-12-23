import SwiftUI
import CorptieConversation

/// One visual contract for Task and Chat cards; actions remain with their owners.
struct ConsoleConversationCardLabel<Summary: View>: View {
    let title: String
    let execution: TaskStatus?
    let needsAttention: Bool
    let status: String
    let isSelected: Bool
    let isFixed: Bool
    let hasScheduledWake: Bool
    let isUnread: Bool
    let isActive: Bool
    var session: TaskSession? = nil
    @ViewBuilder let summary: Summary

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Circle()
                    .fill(execution == .running ? CorptiePalette.running : execution == .failed ? Color.red :
                        (needsAttention || execution == .blocked) ? Color.orange : Color.secondary.opacity(0.65))
                    .frame(width: 7, height: 7)
                    .help(status).accessibilityLabel(status)
                ConsoleProjectTitle(title: title, isWorking: execution == .running, isActive: isActive,
                    fontSize: 13, weight: .semibold)
                    .font(.system(size: 13, weight: .semibold)).lineLimit(2).help(title)
                if let session {
                    if let device = AppStateStore.shared.deviceProjects.titleDevice(for: session.id) {
                        ProjectTitleDeviceBadge(device)
                    }
                    SessionTitleBadges(session: session, showsRole: !session.isPersonalChat)
                }
                if isFixed {
                    Image(systemName: "bookmark.fill")
                        .font(.system(size: 10, weight: .semibold)).foregroundStyle(Color.accentColor)
                        .help(L10n("已固定展示")).accessibilityLabel(L10n("已固定展示"))
                }
                if hasScheduledWake { ConsoleScheduledWakeIcon(isActive: isActive) }
                if isUnread { Circle().fill(.green).frame(width: 6, height: 6) }
            }
            summary
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
        .padding(10)
        .background(isSelected ? Color.accentColor.opacity(0.19) : Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 8))
        .contentShape(Rectangle())
    }
}
