import SwiftUI
import CorptieClientCore
import CorptieConversation

struct CorptieTaskBoardView: View {
    @ObservedObject private var client = EntityAPIClient.shared
    @ObservedObject private var backendClient = BackendClient.shared
    @EnvironmentObject private var router: AppTabRouter
    let project: Project?
    let items: [CorptieWorkerSession]
    @Binding var selectedWorkerSessionId: String?
    let pendingDeletionIds: Set<String>
    let onRequestEdit: (CorptieWorkerSession) -> Void
    let onRequestDeletion: (CorptieWorkerSession) -> Void
    var onRequestReload: () -> Void = {}
    var onRequestLoadMore: () async -> Void = {}
    @State private var boardItems: [CorptieWorkerSession] = []
    @State private var isCreating = false
    @State private var isCreatingProjectChat = false
    @State private var collapsedColumns: Set<CorptieTaskColumn> = []

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                ProjectTitleLabel(project?.projectTitle ?? ClientProjectTitle(L10n("All")))
                    .font(.title3.bold())
                Spacer()
                if project != nil {
                    Button {
                        openOrCreateProjectDiscussion()
                    } label: {
                        Label(L10n("讨论"), systemImage: "bubble.left.and.bubble.right")
                    }
                    .buttonStyle(.corptieAction)
                    Button {
                        isCreating = true
                    } label: {
                        Label(L10n("新建工作项"), systemImage: "plus")
                    }
                    .buttonStyle(.corptieAction)
                }
            }
            HStack(alignment: .top, spacing: 12) {
                ForEach(CorptieTaskColumn.allCases) { column in
                    CorptieTaskColumnView(
                        column: column,
                        items: boardItems.filter { CorptieTaskColumn.column(for: $0.lifecycleState) == column },
                        sessions: backendClient.sessions,
                        selectedWorkerSessionId: $selectedWorkerSessionId,
                        pendingDeletionIds: pendingDeletionIds,
                        onRequestEdit: onRequestEdit,
                        onRequestDeletion: onRequestDeletion,
                        isCollapsed: Binding(
                            get: { collapsedColumns.contains(column) },
                            set: { isCollapsed in
                                if isCollapsed { collapsedColumns.insert(column) }
                                else { collapsedColumns.remove(column) }
                            }
                        )
                    )
                }
            }
            if client.browsedTasksHasMore {
                Button(L10n("加载更多工作项")) {
                    Task { await onRequestLoadMore() }
                }
                .buttonStyle(.corptieActionRow)
                .frame(maxWidth: .infinity, alignment: .center)
            }
        }
        .padding()
        .onAppear { boardItems = items }
        .onChange(of: items) { _, newValue in boardItems = newValue }
        .sheet(isPresented: $isCreating) {
            if let project {
                CorptieTaskCreateView(
                    initialProjectId: project.id
                ) { created in
                    if !boardItems.contains(where: { $0.id == created.id }) {
                        boardItems.append(created)
                    }
                    onRequestReload()
                }
            }
        }
        .sheet(isPresented: $isCreatingProjectChat) {
            if let project {
                NewSessionCreationSheet(fixedProject: project) { session in
                    router.openSession(session.id, source: .createdSession)
                }
            }
        }
    }

    private func openOrCreateProjectDiscussion() {
        guard let project else { return }
        switch ProjectDiscussionRouteDecision.resolve(
            projectId: project.id,
            sessions: backendClient.sessions
        ) {
        case .open(let sessionId):
            router.openSession(sessionId, source: .userSelection)
        case .create:
            isCreatingProjectChat = true
        }
    }
}

// MARK: - 单列

struct CorptieTaskColumnView: View {
    let column: CorptieTaskColumn
    let items: [CorptieWorkerSession]
    let sessions: [TaskSession]
    @Binding var selectedWorkerSessionId: String?
    let pendingDeletionIds: Set<String>
    let onRequestEdit: (CorptieWorkerSession) -> Void
    let onRequestDeletion: (CorptieWorkerSession) -> Void
    @Binding var isCollapsed: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Button {
                    withAnimation(.easeInOut(duration: 0.15)) {
                        isCollapsed.toggle()
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: isCollapsed ? "chevron.right" : "chevron.down")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(.secondary)
                        Text(column.title)
                            .font(.system(size: 12, weight: .semibold))
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.corptieInline)

                Spacer()

                Text("\(items.count)")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(.secondary)
            }
            .padding(.horizontal, 8)

            Divider()

            if !isCollapsed {
                ScrollView {
                    LazyVStack(spacing: 0) {
                        ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                            CorptieTaskCard(
                                item: item,
                                sessions: sessions,
                                isSelected: selectedWorkerSessionId == item.id,
                                isDeletionPending: pendingDeletionIds.contains(item.id)
                            )
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .contentShape(Rectangle())
                                .onTapGesture { selectedWorkerSessionId = item.id }
                                .contextMenu {
                                    Button(L10n("编辑"), systemImage: "square.and.pencil") {
                                        onRequestEdit(item)
                                    }
                                    Divider()
                                    Button(role: .destructive) {
                                        onRequestDeletion(item)
                                    } label: {
                                        Label(L10n("删除 CorptieTask"), systemImage: "trash")
                                    }
                                    .disabled(pendingDeletionIds.contains(item.id) || !DesktopTaskSessionDeletion.available
                                              || DesktopTaskSessionDeletion.cleanup.isPending(item.id))
                                }
                                .taskSessionCleanupRow(DesktopTaskSessionDeletion.cleanup, workerSessionID: item.id,
                                                       sessionID: item.currentSessionId, title: item.title)

                            if index < items.count - 1 {
                                Divider()
                                    .padding(.leading, 12)
                            }
                        }
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .padding(.horizontal, 4)
    }
}

// MARK: - 工作项卡片

struct CorptieTaskCard: View {
    let item: CorptieWorkerSession
    let sessions: [TaskSession]
    let isSelected: Bool
    let isDeletionPending: Bool

    var body: some View {
        HStack(spacing: 10) {
            Capsule()
                .fill(isSelected ? Color.accentColor : Color.secondary.opacity(0.28))
                .frame(width: 3, height: 28)

            VStack(alignment: .leading, spacing: 4) {
                Text(item.title)
                    .font(.body.weight(isSelected ? .semibold : .medium))
                    .lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if let roleId = item.mainRoleId {
                    Text(roleId)
                        .lineLimit(1)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }

                if isDeletionPending || item.deletionStatus == "deleting" {
                    HStack(spacing: 5) {
                        ProgressView().controlSize(.mini)
                        Text(L10n("后台处理中"))
                    }
                    .font(.system(size: 9.5, weight: .medium))
                    .foregroundStyle(.secondary)
                } else {
                    sessionStatusPill
                }
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(isSelected ? Color.accentColor.opacity(0.08) : Color.clear)
        .contentShape(Rectangle())
    }

    private var sessionActivity: CorptieTaskBoundSessionActivity {
        CorptieTaskBoundSessionActivity.resolve(task: item, sessions: sessions)
    }

    private var sessionStatusPill: some View {
        statusPill(
            L10nFormat("Session: %@", sessionActivity.label),
            color: sessionActivity.color
        )
    }

    private func statusPill(_ label: String, color: Color) -> some View {
        HStack(spacing: 4) {
            Circle()
                .fill(color)
                .frame(width: 6, height: 6)
            Text(label)
                .lineLimit(1)
        }
        .font(.system(size: 9.5, weight: .medium))
        .foregroundStyle(color)
        .padding(.horizontal, 6)
        .padding(.vertical, 3)
        .background(color.opacity(0.1), in: Capsule())
    }
}

// MARK: - Agent 行（侧栏 Agent 一览）

struct RoleRow: View {
    let agent: Role

    var body: some View {
        HStack(spacing: 8) {
            Text(avatarInitial)
                .font(.caption.bold())
                .foregroundStyle(.white)
                .frame(width: 22, height: 22)
                .background(Color.blue, in: Circle())

            Text(agent.name)
                .font(.callout)

            Spacer()

            Circle()
                .fill(statusColor)
                .frame(width: 7, height: 7)
        }
        .padding(.vertical, 2)
    }

    private var avatarInitial: String {
        String(agent.name.prefix(1)).uppercased()
    }

    private var statusColor: Color {
        switch agent.status {
        case "available": .green
        case "busy": .orange
        case "offline", "inactive": Color.secondary.opacity(0.5)
        default: Color.secondary.opacity(0.5)
        }
    }
}

// MARK: - 工作项详情（占位）
