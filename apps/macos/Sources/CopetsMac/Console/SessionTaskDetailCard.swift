import Combine
import CorptieConversation
import AppKit
import SwiftUI

func sessionAgentDisplayName(session: TaskSession, roles: [Role]) -> String {
    guard let roleId = session.roleId?.trimmingCharacters(in: .whitespacesAndNewlines),
          !roleId.isEmpty else {
        return "未挂载"
    }
    return roles.first(where: { $0.roleId == roleId })?.name ?? roleId
}

struct SessionCorptieTaskDetailCard: View {
    @ObservedObject private var entityClient = EntityAPIClient.shared
    let workerSessionId: String
    var decoratesSurface = true
    var showsHeader = true
    var embedsInParentScroll = false
    @State private var task: CorptieWorkerSession?
    @State private var isLoading = true

    var body: some View {
        Group {
            if let task, decoratesSurface {
                ConversationDetailDashboard {
                    taskDetail(task, embedsInParentScroll: true)
                }
            } else if let task {
                taskDetail(task, embedsInParentScroll: embedsInParentScroll)
            } else if isLoading {
                ProgressView()
                    .controlSize(.small)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ContentUnavailableView(
                    L10n("Unable to Load CorptieTask"),
                    systemImage: "exclamationmark.triangle",
                    description: Text(L10n("绑定记录可能已不存在"))
                )
            }
        }
        .frame(maxHeight: embedsInParentScroll ? nil : .infinity)
        .task(id: workerSessionId) {
            isLoading = true
            if entityClient.projects.isEmpty {
                await entityClient.refreshProjects()
            }
            if entityClient.repositories.isEmpty {
                await entityClient.refreshRepositories()
            }
            if let cached = entityClient.task(workerSessionId) {
                task = cached
            } else {
                task = await entityClient.task(id: workerSessionId)
            }
            isLoading = false
        }
        .onChange(of: entityClient.tasksRevision) { _, _ in
            if let refreshed = entityClient.task(workerSessionId) {
                task = refreshed
            }
        }
    }

    private func taskDetail(_ task: CorptieWorkerSession, embedsInParentScroll: Bool) -> some View {
        let project = BackendClient.shared.appState.project(task.projectId)
        return CorptieTaskDetailView(
            task: task,
            contributorRoleIds: project?.contributorRoleIds ?? [],
            onRequestReload: {
                Task { await entityClient.refreshProjects() }
            },
            showsHeader: showsHeader,
            embedsInParentScroll: embedsInParentScroll
        )
    }
}
