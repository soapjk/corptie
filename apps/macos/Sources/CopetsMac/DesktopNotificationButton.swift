import CorptieClientCore
import CorptieConversation
import SwiftUI

/// Read badges independently of outline rows. Operation results never
/// acknowledge a conversation or resolve a pending user decision.
struct DesktopNotificationButton: View {
    @ObservedObject private var directory: DesktopProjectDirectory
    private let manager: OperationNotificationManager
    @State private var showing = false

    init(directory: DesktopProjectDirectory = AppStateStore.shared.deviceProjects,
         manager: OperationNotificationManager = .shared) {
        self.directory = directory
        self.manager = manager
    }

    private struct Source: Identifiable {
        let host: ProjectDevice?
        let inbox: OperationNotificationInbox
        var id: ObjectIdentifier { ObjectIdentifier(inbox) }
        @MainActor var name: String { host?.label ?? L10n("本机") }
    }

    private var sources: [Source] {
        var result = directory.includesLocal ? [Source(host: nil, inbox: manager.inbox)] : []
        var included = Set<ObjectIdentifier>()
        for host in directory.visibleHosts {
            guard let inbox = directory.inbox(for: host), included.insert(ObjectIdentifier(inbox)).inserted else { continue }
            result.append(Source(host: host, inbox: inbox))
        }
        return result
    }

    var body: some View {
        let unread = sources.contains { $0.inbox.hasUnread }
        Button { showing.toggle() } label: {
            ConsoleToolbarGlyph.bell
                .overlay(alignment: .topTrailing) {
                    if unread {
                        UnreadSessionDot(label: L10n("有未读通知"), color: .red)
                            .scaleEffect(0.75)
                            .background(WorkbenchCanvasSurface.defaultColor, in: Circle())
                            .padding(.top, 9).padding(.trailing, 8)
                            .allowsHitTesting(false).accessibilityHidden(true)
                    }
                }
        }
        .buttonStyle(.corptieShaped)
        .help(L10n("通知"))
        .accessibilityLabel(L10n("通知"))
        .accessibilityValue(unread ? L10n("有未读通知") : "")
        .accessibilityIdentifier("outline-notifications")
        .conversationCard(isPresented: $showing, toggle: .circle) { panel }
    }

    private var panel: some View {
        let visible = sources.map { (source: $0, history: $0.inbox.history) }.filter { !$0.history.isEmpty }
        return VStack(spacing: 0) {
            HStack {
                Text(L10n("通知")).font(.headline)
                Spacer()
                if !visible.isEmpty {
                    ClearAllButton {
                        let current = Set(sources.map(\.id))
                        for group in visible where current.contains(group.source.id) {
                            if group.source.host == nil {
                                manager.clearHistory(group.history)
                            } else {
                                group.source.inbox.clearHistory(group.history)
                            }
                        }
                    }
                    .accessibilityIdentifier("outline-notifications-clear-all")
                }
                Button { showing = false } label: {
                    Image(systemName: "xmark").frame(width: 28, height: 28).contentShape(Rectangle())
                }
                .buttonStyle(.corptieInline).accessibilityLabel(L10n("关闭"))
                .keyboardShortcut(.cancelAction)
            }
            .padding(.horizontal, 14).frame(height: 44)
            Divider()
            if visible.isEmpty {
                ContentUnavailableView(L10n("暂无通知"), systemImage: "bell")
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 4) {
                        ForEach(visible, id: \.source.id) { group in
                            let source = group.source
                            Label(source.name, systemImage: "desktopcomputer")
                                .font(.subheadline.weight(.semibold)).foregroundStyle(.secondary)
                                .lineLimit(1).padding(.horizontal, 8).padding(.top, 8)
                            ForEach(group.history) { event in
                                row(event, source: source)
                            }
                        }
                    }
                    .padding(8)
                }
            }
        }
        .frame(width: 340, height: visible.isEmpty ? 188 : 370)
        .onAppear { for group in visible { group.source.inbox.markRead() } }
    }

    @ViewBuilder private func row(_ event: OperationNotificationEvent, source: Source) -> some View {
        let hide = manager.preferences.hideDetails
        let label = VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(L10n(hide ? event.category.title : event.name)).font(.body.weight(.medium)).lineLimit(2)
                Spacer()
                Text(event.occurredAt, format: .dateTime.month().day().hour().minute())
                    .font(.caption).foregroundStyle(.secondary)
            }
            Label(L10n(event.outcome.title), systemImage: event.outcome == .succeeded ? "checkmark.circle" : "info.circle")
                .font(.caption).foregroundStyle(.secondary)
            if !hide, !event.summary.isEmpty {
                Text(event.summary).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(8).frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())

        if let host = source.host {
            if let raw = event.sessionID, let id = directory.sessionTarget(raw, on: host) {
                Button {
                    guard directory.inbox(for: host) === source.inbox, directory.sessionTarget(raw, on: host) == id,
                          source.inbox.history.contains(event) else { return }
                    showing = false
                    NotificationCenter.default.openConversation(sessionId: id, messageId: event.decisionMessageID)
                } label: { label }
                .buttonStyle(.corptieRow)
            } else {
                label
            }
        } else if event.sessionID != nil || event.repositoryID != nil {
            Button {
                guard directory.includesLocal, manager.inbox.history.contains(event) else { return }
                showing = false
                var info = ["operationEventId": event.id]
                info["messageId"] = event.decisionMessageID
                manager.handleResponse(info)
            } label: { label }
            .buttonStyle(.corptieRow)
        } else {
            label
        }
    }
}
