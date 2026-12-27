import SwiftUI
import CorptieConversation

/// Renders the workspace rail; selection and sheet ownership remain in the console.
struct ConsoleProjectRail: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let projects: [Project]
    let sessions: [TaskSession]
    let selectedProjectId: String?
    let selectAssistantSpace: () -> Void
    let selectProjectSpace: (String) -> Void
    let editProject: (Project) -> Void
    let deleteProject: (Project) -> Void

    var body: some View {
        let unreadSummary = ProjectRailUnreadSummary(
            sessions: sessions
        )
        return VStack(spacing: 8) {
            Button {
                selectAssistantSpace()
            } label: {
                consoleRailIcon(
                    systemImage: "bubble.left.and.bubble.right",
                    label: L10n("BOT"),
                    isSelected: selectedProjectId == nil,
                    hasUnread: unreadSummary.hasUnreadAssistantSessions
                )
            }
            .buttonStyle(.corptieContainer)

            Divider()
                .padding(.horizontal, 10)

            ScrollViewReader { scrollProxy in
                ScrollView(.vertical) {
                    LazyVStack(spacing: 8) {
                        ForEach(projects) { project in
                            Button {
                                selectProjectSpace(project.id)
                            } label: {
                                consoleRailIcon(
                                    text: projectInitials(project.name),
                                    avatarPath: project.avatarPath,
                                    objectiveID: project.id,
                                    label: project.displayName,
                                    isSelected: selectedProjectId == project.id,
                                    hasUnread: unreadSummary.projectIDs.contains(project.id)
                                )
                                .contextMenu {
                                    Button(L10n("编辑"), systemImage: "square.and.pencil") {
                                        editProject(project)
                                    }
                                    Divider()
                                    Button(L10n("删除"), systemImage: "trash", role: .destructive) {
                                        deleteProject(project)
                                    }
                                }
                            }
                            .buttonStyle(.corptieContainer)
                            .id(project.id)
                        }
                    }
                    .padding(.vertical, 10)
                    .background(ConsoleOverlayScroller(placeOnLeadingEdge: true))
                }
                .mask(projectRailScrollMask)
                .onAppear {
                    scrollSelectedProjectIntoView(using: scrollProxy, animated: false)
                }
                .onChange(of: selectedProjectId) { _, _ in
                    scrollSelectedProjectIntoView(using: scrollProxy, animated: true)
                }
            }

        }
        .padding(.vertical, 10)
    }

    private var projectRailScrollMask: some View {
        VStack(spacing: 0) {
            LinearGradient(colors: [.clear, .black], startPoint: .top, endPoint: .bottom)
                .frame(height: 10)
            Rectangle().fill(.black)
            LinearGradient(colors: [.black, .clear], startPoint: .top, endPoint: .bottom)
                .frame(height: 10)
        }
    }

    private func scrollSelectedProjectIntoView(
        using proxy: ScrollViewProxy,
        animated: Bool
    ) {
        guard let selectedProjectId else { return }
        let action = { proxy.scrollTo(selectedProjectId, anchor: .center) }
        if animated {
            withAnimation(.easeInOut(duration: 0.18), action)
        } else {
            action()
        }
    }

    @ViewBuilder
    private func consoleRailIcon(
        systemImage: String? = nil,
        text: String? = nil,
        avatarPath: String? = nil,
        objectiveID: String? = nil,
        label: String,
        isSelected: Bool,
        hasUnread: Bool
    ) -> some View {
        Group {
            if let objectiveID {
                ObjectiveAvatarView(
                    objectiveID: objectiveID,
                    name: label,
                    avatarPath: avatarPath,
                    size: 42
                )
            } else {
                ZStack {
                    Circle()
                        .fill(Color(nsColor: .controlBackgroundColor))
                        .frame(width: 42, height: 42)
                    if let systemImage {
                        Image(systemName: systemImage)
                            .font(.system(size: 16, weight: .semibold))
                    } else {
                        Text(text ?? "?")
                            .font(.system(size: 12, weight: .bold, design: .rounded))
                            .lineLimit(1)
                    }
                }
            }
        }
        .foregroundStyle(Color.primary)
        .frame(width: 64, height: 50)
        .overlay(alignment: .leading) {
            if isSelected || hasUnread {
                Capsule()
                    .fill(isSelected ? Color.accentColor.opacity(0.78) : Color.green)
                    .frame(
                        width: isSelected ? 4 : 8,
                        height: isSelected ? 24 : 8
                    )
                    .padding(.leading, 2)
                    .transition(.scale(scale: 0.72).combined(with: .opacity))
            }
        }
        .contentShape(Rectangle())
        .help(label)
        .accessibilityLabel(label)
        .accessibilityValue(
            isSelected ? L10n("Selected") : (hasUnread ? L10n("Unread Session") : "")
        )
        .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: isSelected)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: hasUnread)
    }

    private func projectInitials(_ name: String) -> String {
        let compact = name.trimmingCharacters(in: .whitespacesAndNewlines)
        return compact.isEmpty ? "?" : String(compact.prefix(2)).uppercased()
    }

}
