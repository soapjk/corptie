import SwiftUI
import CorptieClientCore
import CorptieConversation

extension PadConnection: DeviceSettingsConnection {
    func settingsFeedback() -> @MainActor (OperationNotificationEvent) -> Void {
        let scope = operationScope
        return { [weak self] event in self?.operationNotifications.complete(event, expectedScope: scope) }
    }
}

struct PadArchivedSettings: View {
    let connection: PadConnection
    let workspace: PadWorkspace
    let active: Bool
    @State private var revision = 0

    var body: some View {
        let devices = connection.deviceScope == nil ? [] : connection.visibleWorkspaceDevices
        if connection.deviceScope != nil && !(devices.count == 1 && devices.first?.route == .current) {
            List {
                if devices.isEmpty {
                    PadPhoneDeviceEmptyState(connection: connection)
                }
                ForEach(devices) { device in
                    PadDeviceArchive(device: device, gateway: connection, active: active, workspace: workspace)
                        .id(device.sessionPageKey(gateway: connection.automationNotificationScope, archived: true))
                }
            }
            .id(revision)
            .refreshable { revision &+= 1 }
        } else {
            singleHostArchive
        }
    }

    private var singleHostArchive: some View {
        let commands = connection.projectCommands()
        return VStack(spacing: 0) {
            if commands.pending?.kind == "task_archive" {
                Button("核对恢复结果") { Task { await commands.reconcile(connection) } }
                    .buttonStyle(.corptieActionRow).disabled(commands.checking || commands.submitting)
            }
            if !commands.notice.isEmpty && (commands.outcome?.pending.kind == "task_archive" || commands.pending != nil) {
                Text(commands.notice).font(.footnote).padding(.horizontal)
            }
            DeviceSettingsPages(connection: connection, active: active, empty: "暂无已归档会话") { cursor in
                let page = try await ClientInventory(transport: connection.transport()).sessions(cursor: cursor, archived: true)
                return (page.items, page.nextCursor)
            } row: { session in
                PadArchivedSessionRow(session: session, connection: connection, active: active)
            }
            .id(revision)
        }
        .onChange(of: commands.outcome) { _, value in
            guard value?.pending.kind == "task_archive", value?.status == "completed" else { return }
            revision &+= 1
            Task { await workspace.inventory(connection) }
        }
    }
}

struct PadArchivedSessionRow: View {
    let session: ClientSession
    let connection: PadConnection
    let active: Bool
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        let commands = connection.projectCommands()
        let phoneFonts = UIDevice.current.userInterfaceIdiom == .phone ? PadPhoneTypography(dynamicTypeSize) : nil
        HStack {
            VStack(alignment: .leading, spacing: 5) {
                Text(session.title).font(phoneFonts?.title).lineLimit(2)
                Text(session.sessionKind == "worker" ? "任务会话" : "聊天")
                    .font(phoneFonts?.preview ?? .caption).foregroundStyle(.secondary)
            }
            Spacer()
            if let logicalID = session.logicalSessionId {
                Button("恢复") {
                    Task {
                        _ = await commands.run(connection, target: .session(logicalID),
                            kind: "task_archive", label: "恢复会话") { api, requestID in
                            try await api.workerSessionCommand(logicalSessionID: logicalID, command: .archive,
                                body: ClientWorkerSessionArchive(requestId: requestID, archived: false))
                        }
                    }
                }
                .buttonStyle(.corptieAction)
                .disabled(commands.isBusy || !active)
            } else {
                Text("请在 Mac 恢复").font(.caption).foregroundStyle(.secondary)
            }
        }
    }
}
