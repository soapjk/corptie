import AppKit
import SwiftUI
import CorptieConversation
import CorptieClientCore

struct ArchivedSessionsSettingsTab: View {
    @ObservedObject var backendClient: BackendClient
    @ObservedObject private var archivedSessionState = BackendClient.shared.archivedSessionController
    @ObservedObject private var directory = AppStateStore.shared.deviceProjects
    @ObservedObject private var selection = AppTabRouter.shared.selectionState
    @Binding var archivedSessionPendingDeletion: TaskSession?

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    Text(L10n("Archived sessions are hidden from the main screen until you restore them."))
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(CorptiePalette.secondaryText)
                }

                Spacer()

                if directory.includesLocal && backendClient.isLoadingArchivedSessions {
                    ProgressView()
                        .controlSize(.small)
                }

                Button(L10n("Refresh"), systemImage: "arrow.clockwise") {
                    if directory.includesLocal {
                        Task { await backendClient.refreshArchivedSessions(sessionKind: .assistantChat) }
                    }
                    Task { await directory.refreshArchives() }
                }
                .buttonStyle(.corptieAction)
                .disabled(directory.discovering || (directory.includesLocal && backendClient.isLoadingArchivedSessions))
            }

            let local = manuallyArchivedSessions
            let hosts = directory.visibleHosts
            if let error = directory.discoveryError {
                Text(error).font(.caption).foregroundStyle(.secondary).textSelection(.enabled)
            }
            if local.isEmpty && hosts.isEmpty {
                ContentUnavailableView(
                    L10n("No archived sessions"),
                    systemImage: "archivebox",
                    description: Text(L10n("Sessions you archive will appear here and can be restored at any time."))
                )
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                List {
                    ForEach(hosts) { host in
                        remoteArchive(host)
                    }
                    ForEach(local) { session in
                        localArchiveRow(session)
                    }
                }
                .listStyle(.inset)
            }

            if directory.includesLocal, backendClient.archivedSessionsHasMore
                || backendClient.isLoadingMoreArchivedSessions
                || backendClient.archivedSessionsLoadError != nil {
                archivedSessionPaginationFooter
            }
        }
        .padding(.top, 8)
        .task(id: selection.selectedTab == .settings && directory.includesLocal) {
            if selection.selectedTab == .settings && directory.includesLocal {
                await backendClient.refreshArchivedSessions(sessionKind: .assistantChat)
            }
        }
    }

    private func remoteArchive(_ host: ProjectDevice) -> some View {
        let key = DesktopProjectDirectory.archiveKey(host.id)
        let items = (directory.archives[host.id] ?? []).filter { $0.sessionKind == SessionKind.assistantChat.rawValue }
        return Section {
            ForEach(items) { DesktopArchiveSummary(item: $0) }
            if let page = directory.pages[key], !page.loading {
                if items.isEmpty && page.loaded { Text(L10n("No archived sessions")).foregroundStyle(.secondary) }
                if let error = page.error { Text(error).font(.caption).foregroundStyle(.secondary) }
                if page.error != nil || page.cursor != nil {
                    Button(L10n(page.error == nil ? "加载更多" : "重试")) {
                        Task { await directory.load(key, next: page.cursor != nil) }
                    }.buttonStyle(.corptieActionRow)
                }
            }
        } header: {
            DesktopArchiveHeading(host: host, directory: directory)
        }
    }

    private func localArchiveRow(_ session: TaskSession) -> some View {
        HStack(spacing: 12) {
            Image(systemName: "archivebox.fill")
                .font(.system(size: 18, weight: .semibold))
                .foregroundStyle(session.accent.color)
                .frame(width: 28)

            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 4) {
                    Text(session.title)
                        .font(.system(size: 13, weight: .semibold))
                        .lineLimit(1)
                    SessionTitleBadges(session: session)
                }
                HStack(spacing: 7) {
                    Text(session.agent)
                    Text("·")
                    Text(session.executionTaskStatus.label)
                    if !session.summary.isEmpty {
                        Text("·")
                        Text(session.summary)
                            .lineLimit(1)
                    }
                }
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(CorptiePalette.secondaryText)
            }

            Spacer(minLength: 8)

            Button(L10n("Restore"), systemImage: "tray.and.arrow.up") {
                backendClient.setArchived(false, session: session)
            }
            .buttonStyle(.corptieInline)

            Button(L10n("Delete"), systemImage: "trash", role: .destructive) {
                archivedSessionPendingDeletion = session
            }
            .buttonStyle(.corptieInline)
        }
        .padding(.vertical, 5)
    }

    private var archivedSessionPaginationFooter: some View {
        HStack(spacing: 10) {
            if backendClient.isLoadingMoreArchivedSessions {
                ProgressView()
                    .controlSize(.small)
                Text(L10n("Loading more archived sessions…"))
            } else if let error = backendClient.archivedSessionsLoadError {
                Text(L10nFormat("Could not load more archived sessions: %@", error))
                    .foregroundStyle(.red)
                    .lineLimit(2)
                Spacer()
                Button(L10n("Retry")) {
                    Task {
                        if backendClient.archivedSessionsHasMore {
                            await backendClient.loadMoreArchivedSessions()
                        } else {
                            await backendClient.refreshArchivedSessions(sessionKind: .assistantChat)
                        }
                    }
                }
                .buttonStyle(.corptieAction)
            } else {
                Text(L10n("More archived sessions are available."))
                Spacer()
                Button(L10n("Load More")) {
                    Task { await backendClient.loadMoreArchivedSessions() }
                }
                .buttonStyle(.corptieAction)
            }
        }
        .font(.system(size: 11, weight: .medium))
        .foregroundStyle(CorptiePalette.secondaryText)
        .padding(.horizontal, 10)
        .padding(.bottom, 8)
    }

    private var manuallyArchivedSessions: [TaskSession] {
        directory.includesLocal ? backendClient.archivedSessions.filter(\.allowsManualArchive) : []
    }
}
